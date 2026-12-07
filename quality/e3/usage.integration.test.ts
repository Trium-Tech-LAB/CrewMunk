// D38 gap lot 1, D39 items 11 and 12: the read-only Usage view over the existing ledger. It reads
// this UTC month's runs and the project cap; per-person spend only for Can manage
// (`project.manage_access`, D37); an unknown cost is never zero; chat shows no cost and no content
// (D30). The ledger rows are seeded in projects of their own, so the totals are exact. Iris's
// metered replies (M2 lot 2) are covered by the Iris suite; here chat has no call and costs 0.
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { readBudgetPosition } from "../../apps/api/dist/workflow/budget-reconciliation.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
const app = Reflect.apply(buildApp, null, [
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true },
]);
// P: the project read, with its caps. R: another project e reads. Q: a project e is not in.
// S and T sit in organizations of their own, away from the fixture's unbound runs: S has caps
// and a binding, T and its organization have none.
const P = randomUUID();
const R = randomUUID();
const Q = randomUUID();
const S = randomUUID();
const T = randomUUID();
const projects = [P, R, Q, S, T];
const organizations = { s: randomUUID(), t: randomUUID() };
const capsS = { org: randomUUID(), project: randomUUID(), account: randomUUID() };
const bindingS = randomUUID();
const ids = fixture.identities;
const hash = "a".repeat(64);
const chatMarker = `usage-private-${randomUUID()}`;
const usage = (project: string) => `/api/e3/projects/${project}/usage`;
const run = {
  settled: randomUUID(),
  reserved: randomUUID(),
  unknownBound: randomUUID(),
  unknownUnbound: randomUUID(),
  neverStarted: randomUUID(),
  lastMonth: randomUUID(),
  reconciled: randomUUID(),
  elsewhere: randomUUID(),
  foreign: randomUUID(),
  // D33: two pilot runs of T pinned to one registered profile, admitted before and after it was
  // qualified.
  pilotBefore: randomUUID(),
  pilotAfter: randomUUID(),
};
const request = { p: randomUUID(), r: randomUUID(), q: randomUUID(), t: randomUUID() };
const preview = { p: randomUUID(), r: randomUUID(), q: randomUUID(), t: randomUUID() };
// The registry is append-only: a digest and model of this suite's own.
const profile = { sha256: randomUUID().replaceAll("-", "").repeat(2), model: "d33-usage" };
const current = { "x-crewmunk-project-representation": "3" };
const caps = { org: randomUUID(), project: randomUUID(), account: randomUUID() };
const binding = randomUUID();
type Totals = {
  settledCents: number;
  reservedCents: number;
  unknownRuns: number;
  runCount: number;
};
type Statement = [string, unknown[]];
let baseline: Totals;
let origin: string;
const cookies: Record<string, string> = {};

async function call(
  key: string,
  url: string,
  method = "GET",
  body?: unknown,
  headers: Record<string, string> = {},
) {
  const response = await fetch(origin + url, {
    method,
    headers: {
      cookie: cookies[key] ?? "",
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...(body ? { "content-type": "application/json" } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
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
async function inTransaction(statements: Statement[], replica: boolean) {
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
// shortcut: the ledger is seeded with triggers off (as the worker suite does) and removed after
// the suite; the product paths that write it are covered by the worker and plan-budget suites.
const unchecked = (statements: Statement[]) => inTransaction(statements, true);
// Access and revocations go through the normal triggers, as in the product.
const checked = (statements: Statement[]) => inTransaction(statements, false);
const manageAccess = [ids.accessOnly.id, "project.manage_access"];
const plan = (titles: Record<string, string>) => ({
  format: "e3-plan-v1",
  tasks: Object.entries(titles).map(([key, title]) => ({
    key,
    title,
    deliverable: key,
    criteria: [key],
    dependencies: [],
  })),
});
function requestRows(
  project: string,
  id: string,
  source: string,
  titles: Record<string, string>,
  phase: string | null = null,
): Statement[] {
  const author = ids.e.id;
  return [
    [
      `INSERT INTO workflow_submission_previews(id,project_id,owner_id,request_key,fingerprint,source,
         source_kind,file_id,sha256,byte_length,prepared_session_id,generation,expires_at)
       VALUES($1,$2,$3,gen_random_uuid(),$4,'{}','direct',gen_random_uuid(),$4,1,'usage-test',1,now())`,
      [source, project, author, hash],
    ],
    [
      `INSERT INTO workflow_requests(id,project_id,author_id,source_preview_id,request_key,fingerprint,plan_revision)
       VALUES($1,$2,$3,$4,gen_random_uuid(),$5,1)`,
      [id, project, author, source, hash],
    ],
    [
      `INSERT INTO workflow_request_revisions(request_id,revision,author_id,title,content,file_id,file_hash,file_bytes)
       VALUES($1,1,$2,'Usage','{}',gen_random_uuid(),$3,1)`,
      [id, author, hash],
    ],
    [
      `INSERT INTO workflow_plans(request_id,revision,request_revision,author_id,payload,sha256,phase)
       VALUES($1,1,1,$2,$3,$4,$5)`,
      [id, author, plan(titles), hash, phase],
    ],
  ];
}
// One run row; `extra` names the columns that make it settled, held or unknown.
function runRow(
  id: string,
  requestId: string,
  key: string,
  actor: string,
  extra: string,
): Statement {
  return [
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash,state,reason,started_at,finished_at,lease_owner,lease_until,
       lease_generation,budget_reserved_cents,budget_spent_cents,budget_binding_id,queued_at)
     SELECT $1,$2,1,$3,$4,'usage-test',gen_random_uuid(),$5,$5,${extra}`,
    [id, requestId, key, actor, hash],
  ];
}
// A pilot run of T's Production revision that never started, by someone outside T.
function pilotRow(id: string, key: string): Statement {
  return [
    `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
       request_key,fingerprint,basis_hash,state,reason,finished_at,lease_generation,
       execution_mode,execution_profile_sha256,git_base_sha,queued_at)
     VALUES($1,$2,1,$3,$4,'usage-test',gen_random_uuid(),$5,$5,'cancelled','CANCELLED_BY_USER',
       now(),0,'e4-go-pilot',$6,$7,now())`,
    [id, request.t, key, ids.accessOnly.id, hash, profile.sha256, "c".repeat(40)],
  ];
}
const thisMonth = "now()";
const lastMonth =
  "(date_trunc('month', now() AT TIME ZONE 'UTC') - interval '1 day') AT TIME ZONE 'UTC'";
const failed = "'failed','EXECUTION_FAILED',now(),now(),NULL,NULL,1";
const uncertain = "'uncertain','RECOVERY_REQUIRED',now(),now(),NULL,NULL,1";

beforeAll(async () => {
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
  // P: accessOnly can manage, e can view. R, S, T: e can view. Q: nobody. d reads none of them.
  await checked([
    ...Object.values(organizations).flatMap((id): Statement[] => [
      ["INSERT INTO organizations(id,name) VALUES($1,'Usage view')", [id]],
      [
        "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2)",
        [id, ids.e.id],
      ],
    ]),
    ...(
      [
        [P, fixture.organizationId],
        [R, fixture.organizationId],
        [Q, fixture.organizationId],
        [S, organizations.s],
        [T, organizations.t],
      ] as const
    ).map(
      ([id, organization]): Statement => [
        "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'Usage view')",
        [id, organization],
      ],
    ),
    ...(
      [
        [P, ids.accessOnly.id, ["project.read", "project.manage_access"]],
        [P, ids.e.id, ["project.read"]],
        [R, ids.e.id, ["project.read"]],
        [S, ids.e.id, ["project.read"]],
        [T, ids.e.id, ["project.read"]],
      ] as const
    ).flatMap(([project, user, granted]): Statement[] => [
      ["INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [project, user]],
      ...granted.map(
        (cap): Statement => [
          "INSERT INTO project_capabilities VALUES($1,$2,$3)",
          [project, user, cap],
        ],
      ),
    ]),
  ]);
  for (const key of ["e", "accessOnly", "d"]) cookies[key] = await login(ids[key]);
  // Earlier suites leave e's own runs in fixture project A. They are read before seeding, so
  // the total across e's projects is checked exactly: this baseline plus the seeded runs.
  const before = await call("e", usage(P));
  expect(before.status).toBe(200);
  baseline = before.body.you.allProjects;
  await unchecked([
    // The project cap is EUR 200; the organization and account caps are wider.
    [
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,900000000),($3,'project',$4,200000000),
              ($5,'account',gen_random_uuid(),900000000)`,
      [caps.org, fixture.organizationId, caps.project, P, caps.account],
    ],
    [
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [binding, P, caps.org, caps.project, caps.account],
    ],
    // S: EUR 50 caps in an organization with no unbound run, so admission counts against them.
    [
      `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
       VALUES ($1,'organization',$2,50000000),($3,'project',$4,50000000),
              ($5,'account',gen_random_uuid(),50000000)`,
      [capsS.org, organizations.s, capsS.project, S, capsS.account],
    ],
    [
      `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
       VALUES ($1,$2,$3,$4,$5)`,
      [bindingS, S, capsS.org, capsS.project, capsS.account],
    ],
    ...requestRows(P, request.p, preview.p, {
      paid: "Fix the thumbnail order",
      held: "Show the selection on a phone",
      lost: "Faster gallery on 4G",
      orphan: "Unbound run with no reported cost",
      dropped: "Cancelled before it started",
      old: "Last month's run",
      accepted: "Reconciled by an accepted liability",
    }),
    ...requestRows(R, request.r, preview.r, { there: "A run in another project" }),
    ...requestRows(Q, request.q, preview.q, { hidden: "A run in a project e cannot read" }),
    // Settled: spend recorded under the binding.
    runRow(run.settled, request.p, "paid", ids.e.id, `${failed},500,420,'${binding}',${thisMonth}`),
    // Reserved: running under a live lease another worker holds, so no sweep touches it.
    runRow(
      run.reserved,
      request.p,
      "held",
      ids.e.id,
      `'running',NULL,now(),NULL,gen_random_uuid(),now()+interval '1 hour',1,600,NULL,'${binding}',${thisMonth}`,
    ),
    // Unknown (bound): terminal, no cost reported, not reconciled: needs reconciliation.
    runRow(
      run.unknownBound,
      request.p,
      "lost",
      ids.accessOnly.id,
      `${uncertain},300,NULL,'${binding}',${thisMonth}`,
    ),
    // Unknown (unbound): it started, then ended with no reservation and no reported cost.
    runRow(
      run.unknownUnbound,
      request.p,
      "orphan",
      ids.accessOnly.id,
      `${failed},NULL,NULL,NULL,${thisMonth}`,
    ),
    // Never started, nothing held: no spend, and not an unknown cost.
    runRow(
      run.neverStarted,
      request.p,
      "dropped",
      ids.accessOnly.id,
      `'cancelled','CANCELLED_BY_USER',NULL,now(),NULL,NULL,0,NULL,NULL,NULL,${thisMonth}`,
    ),
    // Last month: outside the month's figures, still counted by the cumulative project cap.
    runRow(
      run.lastMonth,
      request.p,
      "old",
      ids.e.id,
      `'failed','EXECUTION_FAILED',${lastMonth},${lastMonth},NULL,NULL,1,1000,1000,'${binding}',${lastMonth}`,
    ),
    // Reconciled: no cost reported, then a liability of 350 accepted over its 300 hold.
    runRow(
      run.reconciled,
      request.p,
      "accepted",
      ids.accessOnly.id,
      `${uncertain},300,NULL,'${binding}',${thisMonth}`,
    ),
    [
      `INSERT INTO workflow_run_budget_reconciliations(id,project_id,request_id,run_id,
         budget_binding_id,kind,amount_cents,evidence_sha256,evidence_ref,rationale,position_hash,
         reconciler_id,reconciler_session_id,reconciler_generation,request_key,fingerprint)
       VALUES(gen_random_uuid(),$1,$2,$3,$4,'liability_accepted',350,$5,'usage-test',
         'Accepted after review',$5,$6,'usage-test',1,gen_random_uuid(),$5)`,
      [P, request.p, run.reconciled, binding, hash, ids.a.id],
    ],
    // e's own runs elsewhere: one in R, which e reads; one in Q, which e does not.
    runRow(run.elsewhere, request.r, "there", ids.e.id, `${failed},250,250,NULL,${thisMonth}`),
    runRow(run.foreign, request.q, "hidden", ids.e.id, `${failed},777,777,NULL,${thisMonth}`),
    ...requestRows(
      T,
      request.t,
      preview.t,
      { before: "Admitted before qualification", after: "Admitted after qualification" },
      "production",
    ),
    pilotRow(run.pilotBefore, "before"),
  ]);
  // Qualified after the first pilot run was admitted, before the second (0065 stamps the moment).
  await checked([
    [
      `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
       VALUES($1,'e4-go-pilot','opencode',$2,'low','evidence/usage/D33_RESULT.json')`,
      [profile.sha256, profile.model],
    ],
  ]);
  await unchecked([pilotRow(run.pilotAfter, "after")]);
  // e writes in their private chat of P; its words must never reach the Usage view.
  const listed = await call("e", `/api/chat/projects/${P}/conversations`);
  expect(listed.status).toBe(200);
  const posted = await call(
    "e",
    `/api/chat/projects/${P}/conversations/${listed.body.defaultConversationId}/messages`,
    "POST",
    { requestKey: randomUUID(), text: chatMarker },
  );
  expect(posted.status).toBe(201);
});
afterAll(async () => {
  try {
    await unchecked([
      [
        "DELETE FROM chat_messages WHERE conversation_id IN (SELECT id FROM chat_conversations WHERE project_id=$1)",
        [P],
      ],
      ["DELETE FROM chat_conversations WHERE project_id=$1", [P]],
      ["DELETE FROM workflow_run_budget_reconciliations WHERE project_id=$1", [P]],
      ["DELETE FROM workflow_runs WHERE id=ANY($1::uuid[])", [Object.values(run)]],
      ["DELETE FROM workflow_plans WHERE request_id=ANY($1::uuid[])", [Object.values(request)]],
      [
        "DELETE FROM workflow_request_revisions WHERE request_id=ANY($1::uuid[])",
        [Object.values(request)],
      ],
      ["DELETE FROM workflow_requests WHERE id=ANY($1::uuid[])", [Object.values(request)]],
      [
        "DELETE FROM workflow_submission_previews WHERE id=ANY($1::uuid[])",
        [Object.values(preview)],
      ],
      ["DELETE FROM workflow_budget_bindings WHERE id=ANY($1::uuid[])", [[binding, bindingS]]],
      [
        "DELETE FROM workflow_budget_caps WHERE id=ANY($1::uuid[])",
        [[...Object.values(caps), ...Object.values(capsS)]],
      ],
      ["DELETE FROM project_capabilities WHERE project_id=ANY($1::uuid[])", [projects]],
      ["DELETE FROM project_memberships WHERE project_id=ANY($1::uuid[])", [projects]],
      ["DELETE FROM workflow_authority_versions WHERE project_id=ANY($1::uuid[])", [projects]],
      ["DELETE FROM outbox_events WHERE project_id=ANY($1::uuid[])", [projects]],
      ["DELETE FROM projects WHERE id=ANY($1::uuid[])", [projects]],
      [
        "DELETE FROM organization_memberships WHERE organization_id=ANY($1::uuid[])",
        [Object.values(organizations)],
      ],
      ["DELETE FROM organizations WHERE id=ANY($1::uuid[])", [Object.values(organizations)]],
    ]);
  } finally {
    await app.close();
    await pool.end();
  }
});

describe("Usage view", () => {
  it("refuses a non-member exactly as the other E3 project routes do, and an anonymous caller", async () => {
    const usageRefusal = await call("d", usage(P));
    const requestsRefusal = await call("d", `/api/e3/projects/${P}/requests`);
    expect(usageRefusal.status).toBe(404);
    expect({ status: usageRefusal.status, body: usageRefusal.body }).toEqual({
      status: requestsRefusal.status,
      body: requestsRefusal.body,
    });
    // An unknown project answers the same as a project one cannot read.
    const unknown = await call("d", usage(randomUUID()));
    expect({ status: unknown.status, body: unknown.body }).toEqual({
      status: usageRefusal.status,
      body: usageRefusal.body,
    });
    const anonymous = await fetch(origin + usage(P));
    expect(anonymous.status).toBe(401);
  });

  it("gives a viewer the month's totals and their own spend, and no per-person field at all", async () => {
    const r = await call("e", usage(P));
    expect(r.status).toBe(200);
    expect(r.body.month).toMatch(/^\d{4}-\d{2}$/);
    expect(Object.hasOwn(r.body, "byPerson")).toBe(false);
    expect(r.text).not.toContain("byPerson");
    expect(r.body.you).toEqual({
      project: { settledCents: 420, reservedCents: 600, unknownRuns: 0, runCount: 2 },
      chat: { settledCents: 0, reservedCents: 0, unknownCalls: 0, callCount: 0 },
      // P's two runs and R's one; Q's run is e's too, but e cannot read Q.
      allProjects: {
        settledCents: baseline.settledCents + 670,
        reservedCents: baseline.reservedCents + 600,
        unknownRuns: baseline.unknownRuns,
        runCount: baseline.runCount + 3,
      },
    });
    expect(r.body.project).toMatchObject({
      settledCents: 770,
      reservedCents: 600,
      unknownRuns: 2,
      runCount: 6,
      // The ledger's project cap counts every run bound to it, last month's included.
      cap: { limitCents: 20000, usedOrHeldCents: 2670 },
      // P's caps are bound and on, but the fixture organization holds unbound runs that started
      // with no reported cost or held money (P's orphan, R's, Q's): admission refuses COST_UNKNOWN.
      capStatus: "blocking",
    });
    // The run rows name no person: per-person spend is for Can manage only.
    expect(r.text).not.toContain(ids.accessOnly.id);
    expect(r.text).not.toContain(ids.accessOnly.email);
  });

  it("says in force only where admission would count against the caps, and none where none is set", async () => {
    // S: bound, enabled caps in an organization with no unbound exposure.
    const s = await call("e", usage(S));
    expect(s.status).toBe(200);
    expect(s.body.project).toMatchObject({
      cap: { limitCents: 5000, usedOrHeldCents: 0 },
      capStatus: "in_force",
    });
    // T: no cap in T or its organization, and no binding ever: only plan budgets apply.
    const t = await call("e", usage(T));
    expect(t.status).toBe(200);
    expect(t.body.project).toMatchObject({ cap: null, capStatus: "none" });
  });

  it("never counts a run in a project the viewer cannot read, even the viewer's own", async () => {
    expect((await call("e", usage(Q))).status).toBe(404);
    const r = await call("e", usage(R));
    expect(r.status).toBe(200);
    expect(r.body.you.project).toEqual({
      settledCents: 250,
      reservedCents: 0,
      unknownRuns: 0,
      runCount: 1,
    });
    expect(r.text).not.toContain(run.foreign);
    // R has no cap of its own while the organization's cap is set: admission refuses its runs.
    expect(r.body.project).toMatchObject({ cap: null, capStatus: "blocking" });
  });

  it("gives Can manage each person's spend, members and spenders alike", async () => {
    const r = await call("accessOnly", usage(P));
    expect(r.status).toBe(200);
    const people = Object.fromEntries(
      r.body.byPerson.map((p: { user: { id: string } }) => [p.user.id, p]),
    );
    expect(Object.keys(people).sort()).toEqual([ids.accessOnly.id, ids.e.id].sort());
    expect(people[ids.e.id]).toMatchObject({
      settledCents: 420,
      reservedCents: 600,
      unknownRuns: 0,
      runCount: 2,
    });
    const own = { settledCents: 350, reservedCents: 0, unknownRuns: 2, runCount: 4 };
    expect(people[ids.accessOnly.id]).toMatchObject(own);
    expect(r.body.you.project).toEqual(own);
  });

  it("keeps an unknown cost unknown, never zero, bound or not", async () => {
    const r = await call("e", usage(P));
    expect(r.status).toBe(200);
    const rows = Object.fromEntries(r.body.project.runs.map((x: { id: string }) => [x.id, x]));
    expect(Object.keys(rows).sort()).toEqual(
      [
        run.settled,
        run.reserved,
        run.unknownBound,
        run.unknownUnbound,
        run.neverStarted,
        run.reconciled,
      ].sort(),
    );
    for (const id of [run.unknownBound, run.unknownUnbound]) {
      expect(rows[id].cost).toEqual({ status: "unknown" });
      expect(rows[id].cost).not.toHaveProperty("cents");
    }
    expect(rows[run.neverStarted].cost).toEqual({ status: "settled", cents: 0 });
    expect(rows[run.settled]).toEqual({
      id: run.settled,
      title: "Fix the thumbnail order",
      source: "plan",
      profile: { mode: "simulation", model: null, effort: null, phase: null },
      cost: { status: "settled", cents: 420 },
    });
  });

  it("D33-USAGE-01 names each run's model, effort and phase, for the current client only", async () => {
    const t = await call("e", usage(T), "GET", undefined, current);
    expect(t.status).toBe(200);
    const runs = Object.fromEntries(t.body.project.runs.map((x: { id: string }) => [x.id, x]));
    const pilot = (qualified: boolean) => ({
      mode: "e4-go-pilot",
      model: profile.model,
      effort: "low",
      phase: "production",
      qualified,
    });
    // From the run's pinned profile and its plan revision. The profile was qualified after the
    // first run was admitted: that run is not relabelled as qualified.
    expect(runs[run.pilotBefore].profile).toEqual(pilot(false));
    expect(runs[run.pilotAfter].profile).toEqual(pilot(true));
    // A simulation run has no model nor effort; a revision written before D33 has no phase.
    const p = await call("e", usage(P), "GET", undefined, current);
    expect(p.body.project.runs.find((x: { id: string }) => x.id === run.settled).profile).toEqual({
      mode: "simulation",
      model: null,
      effort: null,
      phase: null,
      qualified: null,
    });
    // Representation 2: its strict schema knows these as nulls only, and no qualified field.
    const legacy = await call("e", usage(T));
    expect(legacy.status).toBe(200);
    const older = Object.fromEntries(
      legacy.body.project.runs.map((x: { id: string }) => [x.id, x]),
    );
    for (const id of [run.pilotBefore, run.pilotAfter])
      expect(older[id].profile).toEqual({
        mode: "e4-go-pilot",
        model: null,
        effort: null,
        phase: null,
      });
  });

  it("reads settled, reserved and reconciled amounts as readBudgetPosition counts them", async () => {
    const r = await call("e", usage(P));
    expect(r.status).toBe(200);
    const rows = Object.fromEntries(r.body.project.runs.map((x: { id: string }) => [x.id, x]));
    const c = await pool.connect();
    const position = async (id: string) =>
      readBudgetPosition(
        c,
        (await c.query("SELECT * FROM workflow_runs WHERE id=$1", [id])).rows[0],
      );
    try {
      for (const [id, status] of [
        [run.settled, "settled"],
        [run.reserved, "reserved"],
        // An accepted liability settles the run at the amount the ledger now counts.
        [run.reconciled, "settled"],
      ] as const)
        expect(rows[id].cost).toEqual({ status, cents: (await position(id)).committedCents });
      expect(await position(run.reconciled)).toMatchObject({
        committedCents: 350,
        ackCents: 350,
        needsReconciliation: false,
      });
      expect((await position(run.unknownBound)).needsReconciliation).toBe(true);
    } finally {
      c.release();
    }
  });

  it("writes nothing: no row, no ledger change, no outbox event", async () => {
    const fingerprint = async () =>
      (
        await pool.query(
          `SELECT
             (SELECT count(*) FROM outbox_events WHERE project_id=$1) AS outbox,
             (SELECT count(*) FROM outbox_events) AS outbox_all,
             (SELECT md5(string_agg(row_to_json(x)::text, '' ORDER BY x.id)) FROM workflow_runs x
               WHERE x.id=ANY($2::uuid[])) AS runs,
             (SELECT count(*) FROM workflow_run_budget_reconciliations WHERE project_id=$1) AS records,
             (SELECT md5(string_agg(row_to_json(x)::text, '' ORDER BY x.id)) FROM workflow_budget_caps x
               WHERE x.id=ANY($3::uuid[])) AS caps,
             (SELECT md5(string_agg(row_to_json(x)::text, '')) FROM workflow_budget_bindings x
               WHERE x.project_id=$1) AS bindings,
             (SELECT count(*) FROM chat_conversations WHERE project_id=$1) AS conversations,
             (SELECT count(*) FROM chat_messages m JOIN chat_conversations c ON c.id=m.conversation_id
               WHERE c.project_id=$1) AS messages,
             (SELECT count(*) FROM workflow_authority_versions WHERE project_id=$1) AS authority,
             (SELECT count(*) FROM workflow_requests WHERE project_id=$1) AS requests`,
          [P, Object.values(run), Object.values(caps)],
        )
      ).rows[0];
    const before = await fingerprint();
    // accessOnly has no chat thread in P: a read that created one would show here.
    for (const key of ["e", "accessOnly", "e", "accessOnly"])
      expect((await call(key, usage(P))).status).toBe(200);
    expect(await fingerprint()).toEqual(before);
  });

  it("reports chat without a model call as no cost and never returns a word of it", async () => {
    for (const key of ["e", "accessOnly"]) {
      const r = await call(key, usage(P));
      expect(r.status).toBe(200);
      expect(r.body.you.chat).toEqual({
        settledCents: 0,
        reservedCents: 0,
        unknownCalls: 0,
        callCount: 0,
      });
      expect(r.text).not.toContain(chatMarker);
    }
  });

  it("drops the per-person field as soon as Can manage is withdrawn", async () => {
    await checked([
      [
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
        [P, ...manageAccess],
      ],
    ]);
    try {
      const r = await call("accessOnly", usage(P));
      expect(r.status).toBe(200);
      expect(Object.hasOwn(r.body, "byPerson")).toBe(false);
      expect(r.text).not.toContain(ids.e.email);
    } finally {
      await checked([["INSERT INTO project_capabilities VALUES($1,$2,$3)", [P, ...manageAccess]]]);
    }
    expect((await call("accessOnly", usage(P))).body.byPerson).toHaveLength(2);
  });

  // Last: a revocation is final, so the binding stays revoked until the suite removes it.
  it("still shows the project cap and what it counts once its binding is revoked", async () => {
    await checked([
      ["UPDATE workflow_budget_bindings SET revoked_at=now() WHERE id=$1", [binding]],
    ]);
    const r = await call("e", usage(P));
    expect(r.status).toBe(200);
    // Admission refuses every run of a project whose caps lost their binding (COST_UNKNOWN).
    expect(r.body.project).toMatchObject({
      cap: { limitCents: 20000, usedOrHeldCents: 2670 },
      capStatus: "blocking",
    });
  });
});
