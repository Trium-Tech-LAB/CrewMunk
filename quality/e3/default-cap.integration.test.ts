// D41 point 2, D25: the product's EUR 200 default cap is an organisation setting, stored as 20000
// cents when the organisation is created, not a cap row. An operator who provisions a binding
// without naming an organisation cap gets the organisation's cap, created from that setting the
// first time; an organisation cap the operator names still wins. Only a member holding
// `can_reconcile_budget` in the organisation changes the setting, audited in the outbox. Lowering
// it lowers the organisation cap in force, never below what that cap already counts; raising it
// leaves the cap to the operator. The default never applies to, raises or replaces an account cap:
// the E4 Go account cap stays at EUR 4.50 (D14, D25). Each case has its own organisation. The
// OP cases drive the operator's own command (apps/api/dist/budget-binding.js), as on the host.
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { GO_PILOT_ACCOUNT_CAP_MICROS } from "../../apps/api/dist/workflow/go-pilot.js";
import { sharedBudgetProjection } from "../../apps/api/dist/workflow/plan-budget.js";
import { type PoolClient, createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
const app = Reflect.apply(buildApp, null, [
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true },
]);
const ids = fixture.identities;
// A: defaulted (02). B: its organisation cap named by the operator (02). C: concurrent first
// bindings (ADV-02). E: the E4 account cap (03). F: the manager's edits (04). G: grant locks.
// H: a hold racing a lowering (ADV-05). I: two same-value changes at once (ADV-04). K: the
// operator's command (OP-01). L: caps the operator made first (OP-02). M: work in flight (OP-03).
// N: refusals that never wait or name their cause (OP-04 to OP-09).
const org = {
  a: randomUUID(),
  b: randomUUID(),
  c: randomUUID(),
  e: randomUUID(),
  f: randomUUID(),
  g: randomUUID(),
  h: randomUUID(),
  i: randomUUID(),
  k: randomUUID(),
  l: randomUUID(),
  m: randomUUID(),
  n: randomUUID(),
};
const P = {
  a1: randomUUID(),
  a2: randomUUID(),
  b: randomUUID(),
  c1: randomUUID(),
  c2: randomUUID(),
  e1: randomUUID(),
  e2: randomUUID(),
  f: randomUUID(),
  g: randomUUID(),
  h: randomUUID(),
  i1: randomUUID(),
  i2: randomUUID(),
  k1: randomUUID(),
  k2: randomUUID(),
  l: randomUUID(),
  m: randomUUID(),
  n1: randomUUID(),
  n2: randomUUID(),
  n3: randomUUID(),
  n4: randomUUID(),
  n5: randomUUID(),
  n6: randomUUID(),
};
const orgOf: Record<keyof typeof P, string> = {
  a1: org.a,
  a2: org.a,
  b: org.b,
  c1: org.c,
  c2: org.c,
  e1: org.e,
  e2: org.e,
  f: org.f,
  g: org.g,
  h: org.h,
  i1: org.i,
  i2: org.i,
  k1: org.k,
  k2: org.k,
  l: org.l,
  m: org.m,
  n1: org.n,
  n2: org.n,
  n3: org.n,
  n4: org.n,
  n5: org.n,
  n6: org.n,
};
const projects = Object.values(P);
// Every cap a case makes on an account (scope_id random): removed with the rest after the suite.
const accounts: string[] = [];
const account = () => {
  const id = randomUUID();
  accounts.push(id);
  return id;
};
const seeded = { request: randomUUID(), preview: randomUUID(), run: randomUUID() };
const hash = "a".repeat(64);
const route = (project: string) => `/api/e3/projects/${project}/organization-default-cap`;
type Statement = [string, unknown[]];
let origin: string;
const cookies: Record<string, string> = {};

async function call(key: string, url: string, method = "GET", body?: unknown) {
  const response = await fetch(origin + url, {
    method,
    headers: {
      cookie: cookies[key] ?? "",
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, body: text ? JSON.parse(text) : null };
}
async function login(person: { email: string; password: string }) {
  const r = await fetch(`${origin}/api/e1/login`, {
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
async function inTransaction(statements: Statement[], replica = false) {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    if (replica) await c.query("SET LOCAL session_replication_role=replica");
    for (const [sql, values] of statements) await c.query(sql, values);
    await c.query("COMMIT");
  } catch (error) {
    await c.query("ROLLBACK");
    throw error;
  } finally {
    c.release();
  }
}
// Provisioning goes through the product's triggers, under the drain they require (0037, 0039).
async function drained<T>(work: () => Promise<T>) {
  await setExecutionDrain(pool, true);
  try {
    return await work();
  } finally {
    await setExecutionDrain(pool, false);
  }
}
const provision = (statements: Statement[]) => drained(() => inTransaction(statements));
const capRow = (id: string, scope: string, scopeId: string, micros: number): Statement => [
  "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES($1,$2,$3,$4)",
  [id, scope, scopeId, micros],
];
// The operator's binding with no organisation cap named.
const defaultedBinding = (
  id: string,
  project: string,
  cap: string | null,
  accountCap: string | null,
): Statement => [
  "INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id) VALUES($1,$2,$3,$4)",
  [id, project, cap, accountCap],
];
const namedBinding = (
  id: string,
  project: string,
  orgCap: string,
  cap: string,
  accountCap: string,
): Statement => [
  `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
   VALUES($1,$2,$3,$4,$5)`,
  [id, project, orgCap, cap, accountCap],
];
async function caps(scopeId: string) {
  const { rows } = await pool.query(
    `SELECT id,scope,limit_micros::text AS micros,enabled FROM workflow_budget_caps
     WHERE scope_id=$1 ORDER BY id`,
    [scopeId],
  );
  return rows;
}
const bindingOf = async (project: string) =>
  (await pool.query("SELECT * FROM workflow_budget_bindings WHERE project_id=$1", [project])).rows;
const micros = async (id: string) =>
  (await pool.query("SELECT limit_micros::text AS m FROM workflow_budget_caps WHERE id=$1", [id]))
    .rows[0]?.m;
const defaultCents = async (id: string) =>
  (await pool.query("SELECT default_cap_cents FROM organizations WHERE id=$1", [id])).rows[0]
    ?.default_cap_cents;
const auditEvents = async (project: string) =>
  (
    await pool.query(
      `SELECT actor_user_id,payload FROM outbox_events
       WHERE type='organization.default_cap_set' AND project_id=$1 ORDER BY created_at,id`,
      [project],
    )
  ).rows;
const setGrant = (organization: string, user: string, granted: boolean) =>
  inTransaction([
    [
      "UPDATE organization_memberships SET can_reconcile_budget=$3 WHERE organization_id=$1 AND user_id=$2",
      [organization, user, granted],
    ],
  ]);
// One project with a bound project cap and its own account cap; the organisation cap defaulted.
async function boundProject(project: string, projectMicros: number, accountMicros: number) {
  const cap = randomUUID();
  const accountCap = account();
  await provision([
    capRow(cap, "project", project, projectMicros),
    capRow(accountCap, "account", randomUUID(), accountMicros),
    defaultedBinding(randomUUID(), project, cap, accountCap),
  ]);
  const [bound] = await bindingOf(project);
  return { binding: bound.id as string, orgCap: bound.organization_cap_id as string, accountCap };
}
// A connection holding a transaction open, for the lock cases.
async function holding(statements: Statement[]) {
  const c = await pool.connect();
  await c.query("BEGIN");
  for (const [sql, values] of statements) await c.query(sql, values);
  return c;
}
// The PUT's answer, or "blocked" if it waits on a lock: a waiting PUT must never hang the suite.
async function racePut(project: string, defaultCapCents: number) {
  const put = call("e", route(project), "PUT", { defaultCapCents });
  const result = await Promise.race([
    put,
    new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 3000)),
  ]);
  return { result, put };
}
async function release(c: PoolClient) {
  await c.query("ROLLBACK").catch(() => {});
  c.release();
}
const cli = fileURLToPath(new URL("../../apps/api/dist/budget-binding.js", import.meta.url));
// The operator's command in its own process, with the database URL alone, as on the host. Its
// answer is one JSON line on success, a refusal on stderr otherwise.
function operator(...args: string[]) {
  return operatorOn(context.databaseUrl, args);
}
function operatorOn(databaseUrl: string, args: string[]) {
  const child = spawn(process.execPath, [cli, ...args], {
    env: { PATH: process.env.PATH, CREWMUNK_DATABASE_URL: databaseUrl },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise<{ code: number | null; out: Record<string, unknown> | null; stderr: string }>(
    (resolve) =>
      child.on("close", (code) =>
        resolve({ code, out: code === 0 ? JSON.parse(stdout) : null, stderr }),
      ),
  );
}
const draining = async () =>
  (await pool.query("SELECT draining FROM execution_maintenance WHERE singleton")).rows[0].draining;
// A request with a one-task plan in a project, seeded under replica (no admission triggers).
type Seed = { preview: string; request: string; run: string };
const requestRows = (project: string, s: Seed): Statement[] => [
  [
    `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,
       source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
     VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'cap-test',1,now())`,
    [s.preview, project, ids.e.id, hash],
  ],
  [
    `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint,plan_revision)
     VALUES($1,$2,$3,$4,gen_random_uuid(),$5,1)`,
    [s.request, project, ids.e.id, s.preview, hash],
  ],
  [
    `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
     VALUES($1,1,$2,'Cap','{}',gen_random_uuid(),$3,1)`,
    [s.request, ids.e.id, hash],
  ],
  [
    `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256)
     VALUES($1,1,1,$2,$3,$4)`,
    [
      s.request,
      ids.e.id,
      {
        format: "e3-plan-v1",
        tasks: [{ key: "paid", title: "Paid", deliverable: "x", criteria: ["x"] }],
      },
      hash,
    ],
  ],
];
const seedRemoval = (s: Seed): Statement[] => [
  ["DELETE FROM workflow_runs WHERE id=$1", [s.run]],
  ["DELETE FROM workflow_plans WHERE request_id=$1", [s.request]],
  ["DELETE FROM workflow_request_revisions WHERE request_id=$1", [s.request]],
  ["DELETE FROM workflow_requests WHERE id=$1", [s.request]],
  ["DELETE FROM workflow_submission_previews WHERE id=$1", [s.preview]],
];

beforeAll(async () => {
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  // As every creation path (solo, fixtures, staging) does: no default named.
  // e views A1, A2, E1, F, G, H, I1, I2, K1, L, M and N1-N6, and is the budget manager of G, H and I from the start. In F accessOnly manages
  // access and the workflow, and a views; a is B's budget manager. d is in none of them.
  const members: [keyof typeof P, string, string[]][] = [
    ["a1", ids.e.id, ["project.read"]],
    ["a2", ids.e.id, ["project.read"]],
    ["e1", ids.e.id, ["project.read"]],
    ["f", ids.e.id, ["project.read"]],
    ["f", ids.accessOnly.id, ["project.read", "project.manage_access", "project.manage_workflow"]],
    ["f", ids.a.id, ["project.read"]],
    ["g", ids.e.id, ["project.read"]],
    ["h", ids.e.id, ["project.read"]],
    ["i1", ids.e.id, ["project.read"]],
    ["i2", ids.e.id, ["project.read"]],
    ["k1", ids.e.id, ["project.read"]],
    // The operator command's actor is a member of the project's organisation.
    ["l", ids.e.id, ["project.read"]],
    ["m", ids.e.id, ["project.read"]],
    ["n1", ids.e.id, ["project.read"]],
    ["n2", ids.e.id, ["project.read"]],
    ["n3", ids.e.id, ["project.read"]],
    ["n4", ids.e.id, ["project.read"]],
    ["n5", ids.e.id, ["project.read"]],
    ["n6", ids.e.id, ["project.read"]],
  ];
  await inTransaction([
    ...Object.values(org).map(
      (id): Statement => ["INSERT INTO organizations(id,name) VALUES($1,'Default cap')", [id]],
    ),
    ...(Object.keys(P) as (keyof typeof P)[]).map(
      (key): Statement => [
        "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Default cap')",
        [P[key], orgOf[key]],
      ],
    ),
    ...members.flatMap(([key, user, granted]): Statement[] => [
      [
        "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
        [orgOf[key], user],
      ],
      ["INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [P[key], user]],
      ...granted.map(
        (cap): Statement => [
          "INSERT INTO project_capabilities VALUES($1,$2,$3)",
          [P[key], user, cap],
        ],
      ),
    ]),
    [
      "INSERT INTO organization_memberships(organization_id,user_id,can_reconcile_budget) VALUES($1,$2,true)",
      [org.b, ids.a.id],
    ],
    [
      "UPDATE organization_memberships SET can_reconcile_budget=true WHERE organization_id=ANY($1::uuid[]) AND user_id=$2",
      [[org.g, org.h, org.i], ids.e.id],
    ],
  ]);
  for (const key of ["e", "accessOnly", "a", "d"]) cookies[key] = await login(ids[key]);
});
afterAll(async () => {
  try {
    // Bindings, caps and bound runs are retained by their triggers; the seeds go with them off.
    await inTransaction(
      [
        [
          `DELETE FROM chat_iris_calls WHERE budget_binding_id IN
             (SELECT id FROM workflow_budget_bindings WHERE project_id=ANY($1::uuid[]))`,
          [projects],
        ],
        [
          `DELETE FROM chat_messages WHERE conversation_id IN
             (SELECT id FROM chat_conversations WHERE project_id=ANY($1::uuid[]))`,
          [projects],
        ],
        ["DELETE FROM chat_conversations WHERE project_id=ANY($1::uuid[])", [projects]],
        ...seedRemoval(seeded),
        ["DELETE FROM outbox_events WHERE project_id=ANY($1::uuid[])", [projects]],
        ["DELETE FROM workflow_budget_bindings WHERE project_id=ANY($1::uuid[])", [projects]],
        [
          "DELETE FROM workflow_budget_caps WHERE scope_id=ANY($1::uuid[]) OR id=ANY($2::uuid[])",
          [[...projects, ...Object.values(org)], accounts],
        ],
        ["DELETE FROM project_capabilities WHERE project_id=ANY($1::uuid[])", [projects]],
        ["DELETE FROM project_memberships WHERE project_id=ANY($1::uuid[])", [projects]],
        ["DELETE FROM workflow_authority_versions WHERE project_id=ANY($1::uuid[])", [projects]],
        ["DELETE FROM projects WHERE id=ANY($1::uuid[])", [projects]],
        [
          "DELETE FROM organization_memberships WHERE organization_id=ANY($1::uuid[])",
          [Object.values(org)],
        ],
        ["DELETE FROM organizations WHERE id=ANY($1::uuid[])", [Object.values(org)]],
      ],
      true,
    );
  } finally {
    await app.close();
    await pool.end();
  }
});

describe("Organisation default cap (D41 point 2)", () => {
  it("DEFAULT-CAP-01 stores EUR 200 with each new organisation and creates no cap", async () => {
    expect(await defaultCents(org.a)).toBe(20000);
    expect(await defaultCents(org.b)).toBe(20000);
    expect(await caps(org.a)).toEqual([]);
    // No cap row, so its projects are not budget-configured: nothing refuses for want of a binding.
    const usage = await call("e", `/api/e3/projects/${P.a1}/usage`);
    expect(usage.status).toBe(200);
    expect(usage.body.project).toMatchObject({ cap: null, capStatus: "none" });
    expect(await call("e", route(P.a1))).toEqual({
      status: 200,
      body: {
        defaultCapCents: 20000,
        canEdit: false,
        organizationCapCents: null,
        organizationCapState: "none",
      },
    });
  });

  it("DEFAULT-CAP-02 creates the organisation cap from the setting when a binding names none", async () => {
    const goAccount = account();
    const projectCap = { a1: randomUUID(), a2: randomUUID(), b: randomUUID() };
    const explicitOrgCap = randomUUID();
    await provision([
      capRow(goAccount, "account", randomUUID(), 4_500_000),
      capRow(projectCap.a1, "project", P.a1, 50_000_000),
      capRow(projectCap.a2, "project", P.a2, 50_000_000),
      capRow(explicitOrgCap, "organization", org.b, 7_000_000),
      capRow(projectCap.b, "project", P.b, 7_000_000),
    ]);
    // ADV-01: another organisation's cap is refused, and no cap is made for A in its place.
    await expect(
      provision([namedBinding(randomUUID(), P.a1, explicitOrgCap, projectCap.a1, goAccount)]),
    ).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("mismatched") });
    expect(await caps(org.a)).toEqual([]);
    expect(await bindingOf(P.a1)).toEqual([]);
    // Outside the drain the binding, and the cap it would create, is refused as before (0037).
    await expect(
      inTransaction([defaultedBinding(randomUUID(), P.a1, projectCap.a1, goAccount)]),
    ).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("drained") });
    expect(await caps(org.a)).toEqual([]);

    await provision([defaultedBinding(randomUUID(), P.a1, projectCap.a1, goAccount)]);
    const [created] = await caps(org.a);
    expect(await caps(org.a)).toEqual([
      { id: created.id, scope: "organization", micros: "200000000", enabled: true },
    ]);
    expect(await bindingOf(P.a1)).toMatchObject([
      { organization_cap_id: created.id, project_cap_id: projectCap.a1, account_cap_id: goAccount },
    ]);
    expect((await call("e", route(P.a1))).body.organizationCapCents).toBe(20000);
    const capStatus = async (project: string) =>
      (await call("e", `/api/e3/projects/${project}/usage`)).body.project.capStatus;
    expect(await capStatus(P.a1)).toBe("in_force");
    // As with an organisation cap the operator makes, A2 now needs its own binding: until then
    // admission refuses its runs (COST_UNKNOWN).
    expect(await capStatus(P.a2)).toBe("blocking");

    // A second project of the organisation reuses its cap: one organisation cap, never a second.
    await provision([defaultedBinding(randomUUID(), P.a2, projectCap.a2, goAccount)]);
    expect(await capStatus(P.a2)).toBe("in_force");
    expect((await caps(org.a)).map((cap) => cap.id)).toEqual([created.id]);
    expect((await bindingOf(P.a2))[0].organization_cap_id).toBe(created.id);

    // An organisation cap the operator names still wins over the setting.
    await provision([namedBinding(randomUUID(), P.b, explicitOrgCap, projectCap.b, goAccount)]);
    expect(await caps(org.b)).toEqual([
      { id: explicitOrgCap, scope: "organization", micros: "7000000", enabled: true },
    ]);
  });

  it("ADV-02 two first bindings at once: the second fails whole and its retry reuses the cap", async () => {
    const projectCap = { c1: randomUUID(), c2: randomUUID() };
    // Two account caps, so the bindings do not queue on one account lock and both try to create.
    const accountCap = { c1: account(), c2: account() };
    await provision([
      capRow(projectCap.c1, "project", P.c1, 1_000_000),
      capRow(projectCap.c2, "project", P.c2, 1_000_000),
      capRow(accountCap.c1, "account", randomUUID(), 1_000_000),
      capRow(accountCap.c2, "account", randomUUID(), 1_000_000),
    ]);
    await drained(async () => {
      const first = await holding([
        defaultedBinding(randomUUID(), P.c1, projectCap.c1, accountCap.c1),
      ]);
      const second = await pool.connect();
      try {
        const {
          rows: [{ pid }],
        } = await second.query("SELECT pg_backend_pid() AS pid");
        await second.query("BEGIN");
        const racing = second
          .query(...defaultedBinding(randomUUID(), P.c2, projectCap.c2, accountCap.c2))
          .then(
            () => null,
            (error) => error,
          );
        // The second waits on the first's uncommitted organisation cap (its scope index).
        await expect
          .poll(
            async () =>
              (await pool.query("SELECT wait_event_type FROM pg_stat_activity WHERE pid=$1", [pid]))
                .rows[0]?.wait_event_type,
            { timeout: 5000 },
          )
          .toBe("Lock");
        await first.query("COMMIT");
        expect(await racing).toMatchObject({ code: "23505" });
        await second.query("ROLLBACK");
      } finally {
        await release(first);
        await release(second);
      }
    });
    // No half state: one organisation cap, the first binding only, no cap left by the second.
    const organisationCaps = await caps(org.c);
    expect(organisationCaps).toHaveLength(1);
    expect(await bindingOf(P.c2)).toEqual([]);
    expect(await caps(P.c2)).toHaveLength(1);
    expect((await bindingOf(P.c1))[0].organization_cap_id).toBe(organisationCaps[0].id);
    // The operator's retry takes the cap the first one made.
    await provision([defaultedBinding(randomUUID(), P.c2, projectCap.c2, accountCap.c2)]);
    expect((await bindingOf(P.c2))[0].organization_cap_id).toBe(organisationCaps[0].id);
    expect(await caps(org.c)).toEqual(organisationCaps);
  });

  it("DEFAULT-CAP-03 never applies to, raises or replaces the E4 Go account cap", async () => {
    // The limit Chat and the pilot accept for the pinned Go cap (D14): EUR 4.50.
    expect(GO_PILOT_ACCOUNT_CAP_MICROS).toBe(4_500_000n);
    // E1: EUR 50 project cap, the EUR 4.50 Go account cap, the organisation cap defaulted.
    const { accountCap: goAccount, orgCap } = await boundProject(P.e1, 50_000_000, 4_500_000);
    expect(await micros(orgCap)).toBe("200000000");
    expect(await micros(goAccount)).toBe("4500000");
    // A binding that names no account cap, or no project cap, is refused: the setting fills only
    // the organisation cap. E2 is unbound, so a filled cap would let its binding through.
    const e2Cap = randomUUID();
    await provision([capRow(e2Cap, "project", P.e2, 1_000_000)]);
    const before = await pool.query("SELECT count(*)::int AS n FROM workflow_budget_caps");
    for (const [cap, accountCap] of [
      [e2Cap, null],
      [null, goAccount],
    ] as const)
      await expect(
        provision([defaultedBinding(randomUUID(), P.e2, cap, accountCap)]),
      ).rejects.toMatchObject({ code: "23514", message: expect.stringContaining("mismatched") });
    expect((await pool.query("SELECT count(*)::int AS n FROM workflow_budget_caps")).rows).toEqual(
      before.rows,
    );
    expect(await micros(goAccount)).toBe("4500000");
    // Under the EUR 200 organisation cap and the EUR 50 project cap, the pinned account cap still
    // binds: EUR 4.50 fits, one more cent does not.
    const c = await pool.connect();
    try {
      const refuse = await sharedBudgetProjection(c, P.e1);
      expect(refuse?.(450)).toBeNull();
      expect(refuse?.(451)).toBe("SHARED_BUDGET_EXHAUSTED");
    } finally {
      c.release();
    }
  });

  it("DEFAULT-CAP-04 lets only the budget manager change the setting, the cap following it down", async () => {
    // F: EUR 500 project and EUR 1000 account caps, the EUR 200 organisation cap defaulted, and a
    // settled EUR 50 run on it.
    const { binding, orgCap, accountCap } = await boundProject(P.f, 500_000_000, 1_000_000_000);
    await inTransaction(
      [
        ...requestRows(P.f, seeded),
        [
          `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
             request_key,fingerprint,basis_hash,state,reason,started_at,finished_at,lease_generation,
             budget_reserved_cents,budget_spent_cents,budget_binding_id)
           VALUES($1,$2,1,'paid',$3,'cap-test',gen_random_uuid(),$4,$4,'failed','EXECUTION_FAILED',
             now(),now(),1,5000,5000,$5)`,
          [seeded.run, seeded.request, ids.e.id, hash, binding],
        ],
      ],
      true,
    );
    const live = (body: object) => ({ canEdit: true, organizationCapState: "in_force", ...body });
    expect(await call("e", route(P.f))).toEqual({
      status: 200,
      body: {
        defaultCapCents: 20000,
        canEdit: false,
        organizationCapCents: 20000,
        organizationCapState: "in_force",
      },
    });
    // Managing access or the workflow is not the budget manager's flag; neither is it held in
    // another organisation.
    for (const key of ["e", "accessOnly", "a"]) {
      const refused = await call(key, route(P.f), "PUT", { defaultCapCents: 100 });
      expect(refused.status, key).toBe(403);
      expect(refused.body.error.code).toBe("FORBIDDEN");
    }
    // A non-member is told the project does not exist, as on every project route.
    expect((await call("d", route(P.f), "PUT", { defaultCapCents: 100 })).status).toBe(404);
    expect((await call("d", route(P.f))).status).toBe(404);
    expect((await fetch(origin + route(P.f))).status).toBe(401);
    expect(await defaultCents(org.f)).toBe(20000);
    expect(await auditEvents(P.f)).toEqual([]);

    // The operator grants the flag (D1: no product route grants it).
    await setGrant(org.f, ids.e.id, true);
    expect((await call("e", route(P.f))).body).toEqual(
      live({ defaultCapCents: 20000, organizationCapCents: 20000 }),
    );
    for (const defaultCapCents of [-1, 1.5, "15000", 2_147_483_648, null])
      expect((await call("e", route(P.f), "PUT", { defaultCapCents })).status).toBe(400);
    expect((await call("e", route(P.f), "PUT", {})).status).toBe(400);
    expect(
      (await call("e", route(P.f), "PUT", { defaultCapCents: 15000, extra: true })).status,
    ).toBe(400);

    // Raising changes the setting only: raising the live cap stays an operator step under drain.
    expect(await call("e", route(P.f), "PUT", { defaultCapCents: 30000 })).toEqual({
      status: 200,
      body: live({ defaultCapCents: 30000, organizationCapCents: 20000 }),
    });
    expect(await micros(orgCap)).toBe("200000000");
    // The same value again changes nothing and records nothing more.
    expect((await call("e", route(P.f), "PUT", { defaultCapCents: 30000 })).status).toBe(200);
    // Below what the cap already counts (the EUR 50 run): refused, nothing changes.
    const below = await call("e", route(P.f), "PUT", { defaultCapCents: 4999 });
    expect(below.status).toBe(409);
    expect(below.body.error.code).toBe("CAP_BELOW_COMMITTED");
    expect(await defaultCents(org.f)).toBe(30000);
    expect(await micros(orgCap)).toBe("200000000");
    // Lower, but still above the cap in force: the cap stays.
    expect((await call("e", route(P.f), "PUT", { defaultCapCents: 25000 })).body).toEqual(
      live({ defaultCapCents: 25000, organizationCapCents: 20000 }),
    );
    expect(await micros(orgCap)).toBe("200000000");
    // Below the cap and down to what it counts: the cap follows, with no drain (0037).
    expect(await call("e", route(P.f), "PUT", { defaultCapCents: 5000 })).toEqual({
      status: 200,
      body: live({ defaultCapCents: 5000, organizationCapCents: 5000 }),
    });
    expect(await micros(orgCap)).toBe("50000000");
    expect(await defaultCents(org.f)).toBe(5000);
    expect(await defaultCents(org.a)).toBe(20000);
    // Only the organisation cap moves: the project and account caps keep theirs.
    expect((await caps(P.f)).map((cap) => cap.micros)).toEqual(["500000000"]);
    expect(await micros(accountCap)).toBe("1000000000");
    // The lowering that moved the cap names it.
    expect(await auditEvents(P.f)).toEqual(
      [
        ["20000", "30000"],
        ["30000", "25000"],
        ["25000", "5000", { id: orgCap, previous: "20000", value: "5000" }],
      ].map(([previous, value, organizationCap]) => ({
        actor_user_id: ids.e.id,
        payload: {
          organizationId: org.f,
          previous,
          value,
          ...(organizationCap && { organizationCap }),
        },
      })),
    );

    // Once the operator withdraws the flag, the change is refused again.
    await setGrant(org.f, ids.e.id, false);
    expect((await call("e", route(P.f), "PUT", { defaultCapCents: 9000 })).status).toBe(403);
    expect(await defaultCents(org.f)).toBe(5000);
  });

  it("GRANT-LOCK-01 a grant change in flight is busy, never read past", async () => {
    // The operator's withdrawal is not committed yet: the PUT neither waits nor uses the old grant.
    const revoking = await holding([
      [
        "UPDATE organization_memberships SET can_reconcile_budget=false WHERE organization_id=$1 AND user_id=$2",
        [org.g, ids.e.id],
      ],
    ]);
    let attempt: Awaited<ReturnType<typeof racePut>>;
    try {
      attempt = await racePut(P.g, 12000);
    } finally {
      await release(revoking);
    }
    const answer = attempt.result === "blocked" ? await attempt.put : attempt.result;
    expect(attempt.result, "the PUT waited on the grant").not.toBe("blocked");
    expect(answer.status).toBe(409);
    expect(answer.body.error.code).toBe("CAPACITY_BUSY");
    expect(await defaultCents(org.g)).toBe(20000);
    // The withdrawal rolled back: the grant holds and the same change now passes.
    expect((await call("e", route(P.g), "PUT", { defaultCapCents: 12000 })).status).toBe(200);
    expect(await defaultCents(org.g)).toBe(12000);
  });

  it("GRANT-LOCK-02 a membership removal in flight is busy, not a deadlock", async () => {
    // A removal locks the membership row, then (0002) the member's projects. The PUT holds the
    // project lock: waiting on the row would close the cycle.
    const before = await defaultCents(org.g);
    const removing = await holding([
      [
        "SELECT 1 FROM organization_memberships WHERE organization_id=$1 AND user_id=$2 FOR UPDATE",
        [org.g, ids.e.id],
      ],
    ]);
    let attempt: Awaited<ReturnType<typeof racePut>>;
    let removal: unknown;
    try {
      attempt = await racePut(P.g, 11000);
      removal = await removing
        .query("DELETE FROM organization_memberships WHERE organization_id=$1 AND user_id=$2", [
          org.g,
          ids.e.id,
        ])
        .then(
          (result) => result.rowCount,
          (error) => error,
        );
    } finally {
      await release(removing);
    }
    const answer = attempt.result === "blocked" ? await attempt.put : attempt.result;
    expect(attempt.result, "the PUT waited on the membership row").not.toBe("blocked");
    expect(answer.status).toBe(409);
    expect(answer.body.error.code).toBe("CAPACITY_BUSY");
    expect(removal, "the removal deadlocked").toBe(1);
    expect(await defaultCents(org.g)).toBe(before);
  });
  it("ADV-04 two identical changes at once write one audit event, with the right previous value", async () => {
    // Through two projects, so the changes do not queue on one project lock: only the
    // organisation row orders them. The operator's lock holds both until they are both waiting.
    const holder = await holding([
      ["SELECT 1 FROM organizations WHERE id=$1 FOR NO KEY UPDATE", [org.i]],
    ]);
    let answers: Awaited<ReturnType<typeof call>>[];
    try {
      const puts = [P.i1, P.i2].map((project) =>
        call("e", route(project), "PUT", { defaultCapCents: 17000 }),
      );
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                `SELECT count(*)::int AS n FROM pg_stat_activity
                 WHERE wait_event_type='Lock' AND query LIKE '%organizations%'`,
              )
            ).rows[0].n,
          { timeout: 5000 },
        )
        .toBe(2);
      await holder.query("COMMIT");
      answers = await Promise.all(puts);
    } finally {
      await release(holder);
    }
    for (const answer of answers)
      expect(answer).toEqual({
        status: 200,
        body: {
          defaultCapCents: 17000,
          canEdit: true,
          organizationCapCents: null,
          organizationCapState: "none",
        },
      });
    expect(await defaultCents(org.i)).toBe(17000);
    expect([...(await auditEvents(P.i1)), ...(await auditEvents(P.i2))]).toEqual([
      {
        actor_user_id: ids.e.id,
        payload: { organizationId: org.i, previous: "20000", value: "17000" },
      },
    ]);
  });

  it("ADV-05 a lowering waits for a hold in flight and counts it", async () => {
    // H: the EUR 200 organisation cap defaulted, nothing spent. An Iris reply's EUR 4.50 hold is
    // being admitted: its transaction holds the cap, as admission does, and has not committed.
    const { binding, orgCap } = await boundProject(P.h, 500_000_000, 1_000_000_000);
    const listed = await call("e", `/api/chat/projects/${P.h}/conversations`);
    expect(listed.status).toBe(200);
    const admitting = await holding([
      ["SELECT 1 FROM workflow_budget_caps WHERE id=$1 FOR NO KEY UPDATE", [orgCap]],
      [
        `INSERT INTO chat_iris_calls(id,conversation_id,purpose,budget_binding_id,model,reserved_cents,
           state,deadline_at,created_at)
         VALUES(gen_random_uuid(),$1,'summary',$2,'default-cap-test',450,'reserved',
           now()+interval '1 hour',now())`,
        [listed.body.defaultConversationId, binding],
      ],
    ]);
    let attempt: Awaited<ReturnType<typeof racePut>>;
    try {
      // EUR 3 is above what the cap counts without the hold and below it with the hold.
      attempt = await racePut(P.h, 300);
      await admitting.query("COMMIT");
    } finally {
      await release(admitting);
    }
    expect(attempt.result, "the lowering did not wait for the cap").toBe("blocked");
    const answer = await attempt.put;
    expect(answer.status).toBe(409);
    expect(answer.body.error.code).toBe("CAP_BELOW_COMMITTED");
    expect(await micros(orgCap)).toBe("200000000");
    expect(await defaultCents(org.h)).toBe(20000);
  });

  it("OP-01 the operator's binding creates the organisation cap from the setting, audited once", async () => {
    // One provider account's cap, made by the command: EUR 4.50, as the pinned Go cap (D14).
    const made = await operator("account-cap", "450");
    expect(made).toMatchObject({ code: 0, out: { status: "created", cents: 450 } });
    const goAccount = made.out?.accountCapId as string;
    accounts.push(goAccount);
    expect(await micros(goAccount)).toBe("4500000");
    // An unknown account cap, project or actor, or an amount that is not whole cents: refused
    // before anything is made.
    for (const args of [
      [P.k1, "5000", randomUUID(), ids.e.email],
      [randomUUID(), "5000", goAccount, ids.e.email],
      [P.k1, "5000", goAccount, "nobody@example.invalid"],
      [P.k1, "50.5", goAccount, ids.e.email],
    ])
      expect((await operator("bind", ...args)).code, args.join(" ")).toBe(1);
    expect(await caps(org.k)).toEqual([]);
    expect(await caps(P.k1)).toEqual([]);

    const bind = (project: string, cents = "5000") =>
      operator("bind", project, cents, goAccount, ids.e.email);
    const first = await bind(P.k1);
    expect(first.code, first.stderr).toBe(0);
    const [orgCap] = await caps(org.k);
    expect(await caps(org.k)).toEqual([
      { id: orgCap.id, scope: "organization", micros: "200000000", enabled: true },
    ]);
    const [projectCap] = await caps(P.k1);
    expect(first.out).toEqual({
      status: "bound",
      projectId: P.k1,
      bindingId: expect.any(String),
      organizationCap: { id: orgCap.id, cents: 20000, created: true },
      projectCap: { id: projectCap.id, cents: 5000 },
      accountCapId: goAccount,
    });
    expect(await bindingOf(P.k1)).toMatchObject([
      {
        id: first.out?.bindingId,
        organization_cap_id: orgCap.id,
        project_cap_id: projectCap.id,
        account_cap_id: goAccount,
        revoked_at: null,
      },
    ]);
    // The setting fills the organisation cap only: the project and account caps are the
    // operator's amounts, the account cap untouched at EUR 4.50.
    expect(projectCap.micros).toBe("50000000");
    expect(await micros(goAccount)).toBe("4500000");
    // The drain was the command's own, held only inside its transaction.
    expect(await draining()).toBe(false);
    const audit = [
      {
        actor_user_id: ids.e.id,
        payload: {
          organizationId: org.k,
          previous: "20000",
          value: "20000",
          organizationCap: { id: orgCap.id, previous: null, value: "20000" },
        },
      },
    ];
    expect(await auditEvents(P.k1)).toEqual(audit);
    expect((await call("e", `/api/e3/projects/${P.k1}/usage`)).body.project.capStatus).toBe(
      "in_force",
    );

    // A rerun changes nothing and records nothing; another amount for the bound project is
    // refused.
    expect(await bind(P.k1)).toMatchObject({
      code: 0,
      out: {
        ...first.out,
        status: "unchanged",
        organizationCap: { id: orgCap.id, cents: 20000, created: false },
      },
    });
    const other = await bind(P.k1, "6000");
    expect(other.code).toBe(1);
    expect(other.stderr).toContain("ALREADY_BOUND");
    expect(await bindingOf(P.k1)).toHaveLength(1);
    expect(await caps(P.k1)).toEqual([projectCap]);
    expect(await auditEvents(P.k1)).toEqual(audit);

    // A second project takes the organisation's cap: no second cap, no second event. A drain the
    // operator set is left as found.
    await setExecutionDrain(pool, true);
    try {
      expect(await bind(P.k2)).toMatchObject({
        code: 0,
        out: { status: "bound", organizationCap: { id: orgCap.id, cents: 20000, created: false } },
      });
      expect(await draining()).toBe(true);
    } finally {
      await setExecutionDrain(pool, false);
    }
    expect((await caps(org.k)).map((cap) => cap.id)).toEqual([orgCap.id]);
    expect(await auditEvents(P.k2)).toEqual([]);
  });

  it("OP-02 keeps the organisation and project caps the operator made, never the setting", async () => {
    const goAccount = account();
    const orgCap = randomUUID();
    const projectCap = randomUUID();
    await provision([
      capRow(goAccount, "account", randomUUID(), 4_500_000),
      capRow(orgCap, "organization", org.l, 7_000_000),
      capRow(projectCap, "project", P.l, 7_000_000),
    ]);
    // Another amount than the project cap already made is refused, and nothing is bound.
    const refused = await operator("bind", P.l, "900", goAccount, ids.e.email);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("PROJECT_CAP_EXISTS");
    expect(await bindingOf(P.l)).toEqual([]);
    expect(await operator("bind", P.l, "700", goAccount, ids.e.email)).toMatchObject({
      code: 0,
      out: {
        status: "bound",
        organizationCap: { id: orgCap, cents: 700, created: false },
        projectCap: { id: projectCap, cents: 700 },
      },
    });
    expect(await caps(org.l)).toEqual([
      { id: orgCap, scope: "organization", micros: "7000000", enabled: true },
    ]);
    expect(await micros(goAccount)).toBe("4500000");
    expect(await auditEvents(P.l)).toEqual([]);
  });

  it("OP-03 answers busy and changes nothing while work is in flight", async () => {
    const goAccount = account();
    await provision([capRow(goAccount, "account", randomUUID(), 4_500_000)]);
    const bind = () => operator("bind", P.m, "5000", goAccount, ids.e.email);
    const untouched = async () => {
      expect(await caps(org.m)).toEqual([]);
      expect(await caps(P.m)).toEqual([]);
      expect(await bindingOf(P.m)).toEqual([]);
      expect(await auditEvents(P.m)).toEqual([]);
      expect(await draining()).toBe(false);
    };
    // An admission in flight holds the maintenance row: the command neither waits nor reads past.
    const admitting = await holding([
      ["SELECT draining FROM execution_maintenance WHERE singleton FOR SHARE", []],
    ]);
    try {
      const busy = await bind();
      expect(busy.code).toBe(1);
      expect(busy.stderr).toContain("CAPACITY_BUSY");
    } finally {
      await release(admitting);
    }
    await untouched();
    // A run in flight, committed: the provisioning trigger's own check (0037, 0039) refuses. The
    // test app's worker settles every orphan, a run with no queue job and no live lease, in its
    // 2 s sweep (worker.ts recoverOrphanedRuns), so the fixture is a running run another worker
    // holds the lease of, as a real one in flight: no sweep touches it.
    const queued = { preview: randomUUID(), request: randomUUID(), run: randomUUID() };
    // A queued orphan instead: once the sweep settles it, a sweep ran while the fixture was held.
    const canary = { preview: randomUUID(), request: randomUUID(), run: randomUUID() };
    await inTransaction(
      [
        ...requestRows(P.m, queued),
        [
          `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
             request_key,fingerprint,basis_hash,state,started_at,lease_generation,lease_owner,lease_until)
           VALUES($1,$2,1,'paid',$3,'cap-test',gen_random_uuid(),$4,$4,'running',now(),1,
             gen_random_uuid(),now()+interval '1 hour')`,
          [queued.run, queued.request, ids.e.id, hash],
        ],
        ...requestRows(P.m, canary),
        [
          `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
             request_key,fingerprint,basis_hash,state,lease_generation)
           VALUES($1,$2,1,'paid',$3,'cap-test',gen_random_uuid(),$4,$4,'queued',0)`,
          [canary.run, canary.request, ids.e.id, hash],
        ],
      ],
      true,
    );
    const stateOf = async (run: string) =>
      (await pool.query("SELECT state FROM workflow_runs WHERE id=$1", [run])).rows[0]?.state;
    try {
      await expect
        .poll(() => stateOf(canary.run), {
          timeout: 10_000,
          message:
            "OP-03 the worker's orphan sweep did not settle the queued canary within 10 s, so no sweep ran while the in-flight fixture was held",
        })
        .not.toBe("queued");
      // Still in flight after the sweep, so the refusal below is 0039's, not a race with it.
      expect(await stateOf(queued.run), "the worker consumed the in-flight fixture").toBe(
        "running",
      );
      const busy = await bind();
      expect(busy.code).toBe(1);
      expect(busy.stderr).toContain("CAPACITY_BUSY");
      await untouched();
    } finally {
      await inTransaction([...seedRemoval(queued), ...seedRemoval(canary)], true);
    }
    // Nothing in flight any more: the same command binds.
    expect((await bind()).out).toMatchObject({
      status: "bound",
      organizationCap: { cents: 20000, created: true },
    });
  });

  // N's account caps: one in use, one disabled (disabling needs no drain, 0037).
  const nAccount = { on: account(), off: account() };
  // Made once, by whichever N case runs first, so each runs alone too.
  let nMade: Promise<void> | undefined;
  const nCaps = () => {
    nMade ??= provision([
      capRow(nAccount.on, "account", randomUUID(), 4_500_000),
      capRow(nAccount.off, "account", randomUUID(), 4_500_000),
    ]).then(() =>
      inTransaction([
        ["UPDATE workflow_budget_caps SET enabled=false WHERE id=$1", [nAccount.off]],
      ]),
    );
    return nMade;
  };
  const nothingFor = async (project: string) => {
    expect(await caps(project)).toEqual([]);
    expect(await bindingOf(project)).toEqual([]);
    expect(await auditEvents(project)).toEqual([]);
    expect(await draining()).toBe(false);
  };
  const bindN = (project: string, accountCap = nAccount.on, email = ids.e.email) =>
    operator("bind", project, "5000", accountCap, email);

  it("OP-04 never waits on the organisation row while holding the maintenance row", async () => {
    await nCaps();
    // A default change in flight holds the organisation row; admissions wait for the maintenance
    // row the command holds, so the command must not wait in turn.
    const changing = await holding([
      ["SELECT 1 FROM organizations WHERE id=$1 FOR NO KEY UPDATE", [org.n]],
    ]);
    const started = Date.now();
    let busy: Awaited<ReturnType<typeof operator>>;
    try {
      busy = await bindN(P.n1);
    } finally {
      await release(changing);
    }
    expect(Date.now() - started, "the command waited on the organisation row").toBeLessThan(2000);
    expect(busy.code).toBe(1);
    expect(busy.stderr).toContain("CAPACITY_BUSY");
    expect(await caps(org.n)).toEqual([]);
    await nothingFor(P.n1);
    expect((await bindN(P.n1)).out).toMatchObject({
      status: "bound",
      organizationCap: { cents: 20000, created: true },
    });
  });

  it("OP-05 refuses a disabled account cap, whose runs would all be refused", async () => {
    await nCaps();
    const off = await bindN(P.n2, nAccount.off);
    expect(off.code).toBe(1);
    expect(off.stderr).toContain("ACCOUNT_CAP_DISABLED");
    await nothingFor(P.n2);
    expect((await bindN(P.n2)).out).toMatchObject({ status: "bound" });
  });

  it("OP-08 refuses to bind again to a disabled project cap, whose runs would all be refused", async () => {
    await nCaps();
    // The project cap of an earlier binding, of the same amount, disabled since.
    const cap = randomUUID();
    await provision([capRow(cap, "project", P.n5, 50_000_000)]);
    await inTransaction([["UPDATE workflow_budget_caps SET enabled=false WHERE id=$1", [cap]]]);
    const off = await bindN(P.n5);
    expect(off.code, "OP-08 bound the project to its disabled cap").toBe(1);
    expect(off.stderr).toContain("PROJECT_CAP_DISABLED");
    expect(await caps(P.n5)).toEqual([
      { id: cap, scope: "project", micros: "50000000", enabled: false },
    ]);
    expect(await bindingOf(P.n5)).toEqual([]);
    expect(await auditEvents(P.n5)).toEqual([]);
    expect(await draining()).toBe(false);
  });

  it("OP-09 a project cap change in flight is busy, never read past", async () => {
    await nCaps();
    const cap = randomUUID();
    await provision([capRow(cap, "project", P.n6, 50_000_000)]);
    // Disabling the cap, not yet committed: a binding read past it would be in force once it is.
    const disabling = await holding([
      ["UPDATE workflow_budget_caps SET enabled=false WHERE id=$1", [cap]],
    ]);
    let busy: Awaited<ReturnType<typeof operator>>;
    try {
      busy = await bindN(P.n6);
    } finally {
      await release(disabling);
    }
    expect(busy.stderr, "OP-09 bound the project past its cap change in flight").toContain(
      "CAPACITY_BUSY",
    );
    expect(busy.code).toBe(1);
    expect(await bindingOf(P.n6)).toEqual([]);
    expect(await auditEvents(P.n6)).toEqual([]);
    expect(await draining()).toBe(false);
    expect((await bindN(P.n6)).out).toMatchObject({
      status: "bound",
      projectCap: { id: cap, cents: 5000 },
    });
  });

  it("OP-06 names as actor only a member of the project's organisation", async () => {
    await nCaps();
    // d exists but is in none of the suite's organisations.
    const outsider = await bindN(P.n3, nAccount.on, ids.d.email);
    expect(outsider.code).toBe(1);
    expect(outsider.stderr).toContain("NOT_FOUND");
    await nothingFor(P.n3);
    expect((await bindN(P.n3)).out).toMatchObject({ status: "bound" });
  });

  it("OP-07 names an unexpected failure's cause, never the connection URL or its password", async () => {
    await nCaps();
    const password = "op07-not-a-secret";
    const unreachable = await operatorOn(
      `postgres://crewmunk:${password}@127.0.0.1:1/crewmunk_test`,
      ["bind", P.n4, "5000", nAccount.on, ids.e.email],
    );
    expect(unreachable.code).toBe(1);
    expect(unreachable.stderr).toContain("ECONNREFUSED");
    expect(unreachable.stderr).toContain("nothing changed");
    expect(unreachable.stderr).not.toContain(password);
    expect(unreachable.stderr).not.toContain("postgres://");
    await nothingFor(P.n4);
  });
});
