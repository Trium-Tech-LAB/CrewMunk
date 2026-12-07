// D11: the solo server against PostgreSQL 18 — startup, the access token and a restart.
import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AssignableCapabilitySchema, ideaSubmissionSource } from "@crewmunk/contracts";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { setExecutionDrain } from "../../apps/api/src/execution-maintenance.js";
import { prepareSoloInstance, soloAccessDigest } from "../../apps/api/src/solo.js";
import { GO_PILOT_ACCOUNT_CAP_MICROS } from "../../apps/api/src/workflow/go-pilot.js";
import { sharedBudgetProjection } from "../../apps/api/src/workflow/plan-budget.js";
import { stagingWorkflowPaths } from "../../apps/api/src/workflow/staging-storage.js";
import {
  createDatabase,
  migrateDatabase,
  prepareSoloDatabase,
} from "../../packages/db/src/index.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const contextPath = process.env.CREWMUNK_E1_CONTEXT_PATH;
if (!contextPath) throw new Error("The private recipe context is required.");
const context = JSON.parse(await readFile(contextPath, "utf8")) as { databaseUrl: string };
// The solo instance database sits beside the E1 fixture database in the same PostgreSQL 18.
const soloUrl = context.databaseUrl.replace(/\/crewmunk_test$/, "/crewmunk");
const admin = createDatabase(context.databaseUrl);
const opened: { close(): Promise<unknown> }[] = [];
const children: ChildProcess[] = [];

async function freshSoloDatabase(options = "") {
  await admin.pool.query("DROP DATABASE IF EXISTS crewmunk WITH (FORCE)");
  await admin.pool.query(`CREATE DATABASE crewmunk ${options}`);
  const solo = createDatabase(soloUrl, true);
  opened.push({ close: () => solo.pool.end() });
  await migrateDatabase(solo.db, path.join(ROOT, "packages/db/migrations"));
  return solo;
}
beforeEach(async () => {
  await admin.pool.query("DROP DATABASE IF EXISTS crewmunk WITH (FORCE)");
});
afterEach(async () => {
  for (const child of children.splice(0)) await stop(child);
  await Promise.all(opened.splice(0).map((item) => item.close()));
});
afterAll(async () => {
  await admin.pool.query("DROP DATABASE IF EXISTS crewmunk WITH (FORCE)");
  await admin.pool.query("DROP ROLE IF EXISTS crewmunk_solo");
  await admin.pool.end();
});

const count = async (pool: { query: typeof admin.pool.query }, sql: string) =>
  Number((await pool.query(sql)).rows[0].count);

describe("solo startup", () => {
  test("the first start creates one owner, one organisation and its membership; a restart keeps them and ends every session", async () => {
    const { pool } = await freshSoloDatabase();
    const owner = await prepareSoloInstance(pool);
    expect(await prepareSoloInstance(pool)).toBe(owner);
    expect(await count(pool, 'SELECT count(*) FROM "user"')).toBe(1);
    expect(await count(pool, "SELECT count(*) FROM account")).toBe(0);
    expect(await count(pool, "SELECT count(*) FROM organizations")).toBe(1);
    const membership = async () =>
      (
        await pool.query(
          "SELECT user_id, can_create_projects, can_reconcile_budget FROM organization_memberships",
        )
      ).rows;
    // D24, D41: the solo owner is also the organisation's budget manager.
    const manager = [{ user_id: owner, can_create_projects: true, can_reconcile_budget: true }];
    expect(await membership()).toEqual(manager);
    await pool.query(
      "INSERT INTO session (id,token,user_id,expires_at,updated_at) VALUES ($1,$2,$3,now()+interval '1 hour',now())",
      [randomUUID(), randomUUID(), owner],
    );
    // A solo database made before the owner held that right gets it at its next start.
    await pool.query("UPDATE organization_memberships SET can_reconcile_budget=false");
    await prepareSoloInstance(pool);
    expect(await count(pool, "SELECT count(*) FROM session")).toBe(0);
    expect(await membership()).toEqual(manager);
  });

  test("refuses to start with a second user", async () => {
    const { pool } = await freshSoloDatabase();
    await prepareSoloInstance(pool);
    await pool.query(
      `INSERT INTO "user" (id,name,email,updated_at) VALUES ($1,'Second','second@solo.invalid',now())`,
      [randomUUID()],
    );
    await expect(prepareSoloInstance(pool)).rejects.toThrow(/solo/i);
  });

  test("refuses to start with a credential account", async () => {
    const { pool } = await freshSoloDatabase();
    const owner = await prepareSoloInstance(pool);
    await pool.query(
      "INSERT INTO account (id,account_id,provider_id,user_id,password,updated_at) VALUES ($1,$2,'credential',$2,'hash',now())",
      [randomUUID(), owner],
    );
    await expect(prepareSoloInstance(pool)).rejects.toThrow(/solo/i);
  });
});

describe("solo access token", () => {
  const soloApp = (token: string) => {
    const origin = "http://127.0.0.1:3299";
    const app = buildApp({
      databaseUrl: soloUrl,
      authSecret: randomBytes(32).toString("base64url"),
      apiOrigin: origin,
      webOrigin: origin,
      mode: "solo",
      soloLaunch: { accessTokenSha256: soloAccessDigest(token) },
    });
    opened.push(app);
    return app;
  };
  test("opens one solo session, then refuses the same token", async () => {
    const { pool } = await freshSoloDatabase();
    const owner = await prepareSoloInstance(pool);
    const token = randomBytes(32).toString("base64url");
    const app = soloApp(token);
    const exchanged = await app.inject(`/api/e1/local-access?token=${token}`);
    expect(exchanged.statusCode).toBe(303);
    expect(exchanged.headers.location).toBe("/");
    const setCookie = String(exchanged.headers["set-cookie"]);
    // A solo-only name never collides with the E1 loopback instance's cookie on 127.0.0.1.
    expect.soft(setCookie).toMatch(/^crewmunk-solo\.session_token=/);
    expect.soft(setCookie).toMatch(/; SameSite=Strict(;|$)/);
    expect(setCookie).toMatch(/; HttpOnly(;|$)/);
    expect(exchanged.headers["referrer-policy"]).toBe("no-referrer");
    const cookie = setCookie.split(";", 1)[0];
    const session = await app.inject({ url: "/api/e1/session", headers: { cookie } });
    expect(session.statusCode).toBe(200);
    expect(session.json()).toMatchObject({ user: { id: owner }, mode: "solo" });
    const reused = await app.inject(`/api/e1/local-access?token=${token}`);
    expect(reused.statusCode).toBe(403);
    expect(reused.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(reused.headers["set-cookie"]).toBeUndefined();
    expect(await count(pool, "SELECT count(*) FROM session")).toBe(1);
  });

  test("two parallel exchanges of one token open one session", async () => {
    const { pool } = await freshSoloDatabase();
    await prepareSoloInstance(pool);
    const token = randomBytes(32).toString("base64url");
    const app = soloApp(token);
    const url = `/api/e1/local-access?token=${token}`;
    const results = await Promise.all([app.inject(url), app.inject(url), app.inject(url)]);
    expect(results.map((result) => result.statusCode).sort()).toEqual([303, 403, 403]);
    expect(await count(pool, "SELECT count(*) FROM session")).toBe(1);
  });

  test("D32: the implicit owner gets one private Main thread, more conversations, drafts and search", async () => {
    // A solo cluster started from Finder may get the C locale; search must still fold "É".
    const { pool } = await freshSoloDatabase("TEMPLATE template0 ENCODING 'UTF8' LOCALE 'C'");
    const owner = await prepareSoloInstance(pool);
    const project = randomUUID();
    await pool.query(
      "INSERT INTO projects (id,organization_id,name) SELECT $1,organization_id,'Solo' FROM organization_memberships",
      [project],
    );
    await pool.query("INSERT INTO project_memberships (project_id,user_id) VALUES ($1,$2)", [
      project,
      owner,
    ]);
    await pool.query(
      "INSERT INTO project_capabilities (project_id,user_id,capability) VALUES ($1,$2,'project.read')",
      [project, owner],
    );
    const token = randomBytes(32).toString("base64url");
    const app = soloApp(token);
    const exchanged = await app.inject(`/api/e1/local-access?token=${token}`);
    const cookie = String(exchanged.headers["set-cookie"]).split(";", 1)[0] ?? "";
    const call = async (method: "GET" | "POST", url: string, payload?: object) => {
      const response = await app.inject({
        method,
        url: `/api/chat/projects/${project}${url}`,
        headers: {
          cookie,
          ...(method !== "GET" && { origin: "http://127.0.0.1:3299", "x-crewmunk-csrf": "1" }),
        },
        ...(payload && { payload }),
      });
      return { status: response.statusCode, body: response.json() };
    };
    const listed = await call("GET", "/conversations");
    expect(listed.status).toBe(200);
    expect(listed.body.conversations).toEqual([
      expect.objectContaining({ id: listed.body.defaultConversationId, title: "Main" }),
    ]);
    const main = listed.body.defaultConversationId;
    expect(
      (
        await call("POST", `/conversations/${main}/messages`, {
          requestKey: randomUUID(),
          text: "Idée solo saphir",
        })
      ).status,
    ).toBe(201);
    const second = await call("POST", "/conversations", {
      requestKey: randomUUID(),
      title: "Autre sujet",
    });
    expect(second.status).toBe(201);
    expect(
      (
        await call("POST", `/conversations/${second.body.conversation.id}/drafts`, {
          requestKey: randomUUID(),
          title: "Brouillon saphir",
        })
      ).status,
    ).toBe(201);
    const found = await call("GET", "/search?q=saphir");
    expect(found.body.messages.map((m: { text: string }) => m.text)).toEqual(["Idée solo saphir"]);
    expect(found.body.drafts.map((d: { title: string }) => d.title)).toEqual(["Brouillon saphir"]);
    expect((await call("GET", "/conversations")).body.conversations).toHaveLength(2);
    expect(
      (
        await call("POST", `/conversations/${main}/messages`, {
          requestKey: randomUUID(),
          text: "Été chargé, ÇA RESTE privé",
        })
      ).status,
    ).toBe(201);
    for (const q of ["été", "ÉTÉ", "ça reste"])
      expect(
        (await call("GET", `/search?q=${encodeURIComponent(q)}`)).body.messages.map(
          (m: { text: string }) => m.text,
        ),
        q,
      ).toEqual(["Été chargé, ÇA RESTE privé"]);
  });
});

async function freePort() {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen({ host: "127.0.0.1", port: 0 }, resolve));
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  return port;
}
async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  await exited;
}
const spawnSolo = (env: Record<string, string>) => {
  const child = spawn(process.execPath, [path.join(ROOT, "apps/api/dist/main-solo.js")], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...env },
  });
  children.push(child);
  return child;
};
// A launch expected to refuse: resolves with its exit code and whether it ever became ready.
async function refusedLaunch(env: Record<string, string>) {
  const child = spawnSolo({ PORT: String(await freePort()), ...env });
  let ready = false;
  createInterface({ input: child.stdout }).on("line", (line) => {
    if (line.includes("solo-ready")) ready = true;
  });
  const [code] = await once(child, "exit");
  return { code, ready };
}
// The one-way switch to team mode; resolves with its exit code and what it printed on stderr.
async function soloToTeam(env: Record<string, string> = { CREWMUNK_DATABASE_URL: soloUrl }) {
  const child = spawn(process.execPath, [path.join(ROOT, "apps/api/dist/solo-to-team.js")], {
    cwd: ROOT,
    stdio: ["ignore", "ignore", "pipe"],
    env: { PATH: process.env.PATH, ...env },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const [code] = await once(child, "exit");
  return { code: code as number, stderr };
}
// One launch of the real entry point; resolves with its `solo-ready` line.
async function launch(dataDir: string, port: number) {
  const child = spawnSolo({
    CREWMUNK_DATABASE_URL: soloUrl,
    CREWMUNK_SOLO_DATA_DIR: dataDir,
    PORT: String(port),
  });
  const lines = createInterface({ input: child.stdout });
  const failed = once(child, "exit").then(([code]) => {
    throw new Error(`main-solo stopped before ready (${code}).`);
  });
  const ready = (async () => {
    for await (const line of lines) {
      const event = JSON.parse(line) as { event: string; origin: string; token: string };
      if (event.event === "solo-ready") return event;
    }
    throw new Error("No solo-ready line.");
  })();
  return { child, ...(await Promise.race([ready, failed])) };
}
function browser(origin: string) {
  let cookie = "";
  return {
    async access(token: string) {
      const response = await fetch(`${origin}/api/e1/local-access?token=${token}`, {
        redirect: "manual",
      });
      const set = response.headers.get("set-cookie");
      if (set) cookie = set.split(";", 1)[0] ?? "";
      return response;
    },
    async call(method: string, url: string, body?: unknown, csrf = true) {
      const response = await fetch(`${origin}${url}`, {
        method,
        headers: {
          cookie,
          "x-crewmunk-project-representation": "3",
          ...(method !== "GET" && {
            origin,
            ...(csrf && { "x-crewmunk-csrf": "1" }),
            "content-type": "application/json",
          }),
        },
        ...(body !== undefined && { body: JSON.stringify(body) }),
      });
      return { status: response.status, body: await response.json().catch(() => null) };
    },
  };
}

describe("solo end to end without a paid model", () => {
  test("launch, exchange the token, idea project, request and plan, then restart and find them", async () => {
    const dataDir = await realpath(await mkdtemp(path.join(tmpdir(), "crewmunk-solo-")));
    try {
      const port = await freePort();
      const first = await launch(dataDir, port);
      expect(first.origin).toBe(`http://127.0.0.1:${port}`);
      expect(first.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      // The API runs as the database's non-superuser owner; the superuser only set it up.
      const owner_ = await admin.pool.query(
        `SELECT r.rolname, r.rolsuper, r.rolcreaterole, r.rolcreatedb FROM pg_database d
         JOIN pg_roles r ON r.oid=d.datdba WHERE d.datname='crewmunk'`,
      );
      expect(owner_.rows).toEqual([
        { rolname: "crewmunk_solo", rolsuper: false, rolcreaterole: false, rolcreatedb: false },
      ]);
      const users = await admin.pool.query(
        "SELECT DISTINCT usename FROM pg_stat_activity WHERE datname='crewmunk'",
      );
      expect(users.rows).toEqual([{ usename: "crewmunk_solo" }]);
      const owner = browser(first.origin);
      expect((await owner.call("GET", "/api/e1/session")).status).toBe(401);
      const exchanged = await owner.access(first.token);
      expect(exchanged.status).toBe(303);
      expect(exchanged.headers.get("location")).toBe("/");
      expect((await owner.access(first.token)).status).toBe(403);
      const page = await fetch(`${first.origin}/`);
      expect(page.status).toBe(200);
      expect(await page.text()).toContain('<div id="root">');
      expect((await owner.call("GET", "/api/e1/session")).body).toMatchObject({ mode: "solo" });

      const { body: organizations } = await owner.call("GET", "/api/e3/idea/organizations");
      expect(organizations.organizations).toHaveLength(1);
      const content = {
        audience: "Moi",
        objective: "Noter mes idées",
        result: "Une liste lisible",
        criteria: ["La liste s’affiche"],
      };
      const creation = {
        organizationId: organizations.organizations[0].id,
        name: "Projet solo",
        requestKey: randomUUID(),
        content,
      };
      // CSRF stays enforced in solo.
      const forged = await owner.call("POST", "/api/e3/idea/projects", creation, false);
      expect(forged.status).toBe(403);
      expect(forged.body).toMatchObject({ error: { code: "ORIGIN_NOT_ALLOWED" } });
      const created = await owner.call("POST", "/api/e3/idea/projects", creation);
      expect(created.status).toBe(201);
      const project = created.body.project;
      // D24: the solo owner holds every assignable capability on the projects it creates.
      expect([...project.capabilities].sort()).toEqual(
        ["project.read", ...AssignableCapabilitySchema.options].sort(),
      );
      const base = `/api/e3/projects/${project.id}`;
      const prepared = await owner.call("POST", `${base}/submission-previews`, {
        requestKey: randomUUID(),
        source: ideaSubmissionSource(project.name, content),
      });
      expect(prepared.status).toBe(201);
      const { preview } = prepared.body;
      expect(
        (
          await owner.call("POST", `${base}/submission-previews/${preview.id}/confirm`, {
            sha256: preview.sha256,
          })
        ).status,
      ).toBe(200);
      const sent = await owner.call("POST", `${base}/requests`, {
        requestKey: randomUUID(),
        previewId: preview.id,
        sha256: preview.sha256,
        ideaRevision: 1,
      });
      expect(sent.status).toBe(201);
      const requestPath = `${base}/requests/${sent.body.request.id}`;
      const triaged = await owner.call("PUT", `${requestPath}/triage`, {
        requestKey: randomUUID(),
        expectedVersion: sent.body.request.version,
        channel: "application",
        risk: "low",
        priority: 0,
      });
      expect(triaged.status).toBe(200);
      const planned = await owner.call("PUT", `${requestPath}/plan`, {
        requestKey: randomUUID(),
        expectedVersion: triaged.body.request.version,
        plan: {
          format: "e3-plan-v1",
          tasks: [
            {
              key: "liste",
              title: "Afficher la liste",
              deliverable: "Une page",
              criteria: ["La liste s’affiche"],
              dependencies: [],
            },
          ],
        },
      });
      expect(planned.status).toBe(200);
      // D17: the owner's plan is a solo decision; nothing is approved before the owner's vote.
      expect(planned.body.request.decision).toMatchObject({ status: "none", solo: true });
      expect(planned.body.request.planHistory).toEqual([
        expect.objectContaining({ revision: 1, solo: true }),
      ]);
      const ownerId = (await owner.call("GET", "/api/e1/session")).body.user.id as string;
      const ruled = await owner.call("PUT", `${requestPath}/decision-rule`, {
        requestKey: randomUUID(),
        expectedVersion: planned.body.request.version,
        rule: {
          mode: "named",
          reviewerIds: [ownerId],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      });
      expect(ruled.status).toBe(200);
      expect(ruled.body.request.decision).toMatchObject({
        status: "pending",
        waitingOn: "reviewers",
        solo: true,
      });
      expect(ruled.body.request.decision.ruleSetByAuthor).toBeUndefined();
      expect(ruled.body.request.currentDecisionEligibility).toEqual({
        canDecide: true,
        reason: null,
      });
      expect(ruled.body.request.taskEligibility[0].blockedReasons).toContain("DECISION_REQUIRED");
      // API-S5-1 (D17): while solo, the owner's own plan waits on the owner.
      const queue = async () =>
        (await owner.call("GET", `${base}/requests`)).body.requests.map(
          (row: { reviewQueue?: string | null }) => row.reviewQueue,
        );
      expect(await queue(), "API-S5-1 solo owner").toEqual(["needs_you"]);
      const voted = await owner.call("POST", `${requestPath}/decisions`, {
        requestKey: randomUUID(),
        expectedVersion: ruled.body.request.version,
        basisHash: ruled.body.request.approvalBasisHash,
        choice: "approve",
        comment: "",
      });
      expect(voted.status).toBe(201);
      expect(voted.body.request.decision).toMatchObject({ status: "approved", solo: true });
      expect(voted.body.request.decisions).toEqual([
        expect.objectContaining({ choice: "approve", invalidated: false, solo: true }),
      ]);
      expect(await queue(), "API-S5-1 solo decided").toEqual(["decided"]);
      const admitted = await owner.call("POST", `${requestPath}/tasks/liste/runs`, {
        requestKey: randomUUID(),
        expectedVersion: voted.body.request.version,
        planRevision: 1,
        basisHash: voted.body.request.approvalBasisHash,
      });
      expect(admitted.status).toBe(202);
      const runPath = `${requestPath}/runs/${admitted.body.run.id}`;
      let run = admitted.body.run;
      for (let i = 0; i < 100 && run.state !== "simulated"; i++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        run = (await owner.call("GET", runPath)).body.run;
      }
      // Claimed by the worker and completed by the deterministic executor, with no paid call.
      expect(run).toMatchObject({ state: "simulated", reason: null });
      expect(run.startedAt).not.toBeNull();
      expect(run.receipt).toMatchObject({
        kind: "simulated",
        externalCalls: 0,
        modelCostEur: null,
        modelTokens: null,
      });
      const solo = createDatabase(soloUrl, true);
      opened.push({ close: () => solo.pool.end() });
      const cost = await solo.pool.query(
        `SELECT (workflow_run_budget_position(id)).committed_cents::int AS cents, lease_owner
         FROM workflow_runs WHERE id=$1`,
        [run.id],
      );
      expect(cost.rows).toEqual([{ cents: 0, lease_owner: null }]);
      // Review: the request reads back approved, as a solo decision, with its run.
      const reviewed = await owner.call("GET", requestPath);
      expect(reviewed.body.request.decision).toMatchObject({ status: "approved", solo: true });
      expect(reviewed.body.request.runs).toEqual([
        expect.objectContaining({ id: run.id, state: "simulated" }),
      ]);

      await stop(first.child);
      const second = await launch(dataDir, port);
      expect(second.token).not.toBe(first.token);
      // One launch, one session: the first launch's cookie no longer opens anything.
      expect((await owner.call("GET", "/api/e1/session")).status).toBe(401);
      expect((await owner.access(first.token)).status).toBe(403);
      expect((await owner.access(second.token)).status).toBe(303);
      const { body: listed } = await owner.call("GET", "/api/e1/projects");
      expect(listed.projects.map((item: { id: string }) => item.id)).toEqual([project.id]);
      const reread = await owner.call("GET", requestPath);
      expect(reread.status).toBe(200);
      expect(reread.body.request.plan.payload.tasks[0].key).toBe("liste");
      expect(reread.body.request.decision).toMatchObject({ status: "approved", solo: true });
      expect(reread.body.request.runs).toEqual([
        expect.objectContaining({ id: run.id, state: "simulated" }),
      ]);
      // A second request, decided but never run when the owner switches to team mode.
      const other = await owner.call("POST", "/api/e3/idea/projects", {
        ...creation,
        name: "Projet solo B",
        requestKey: randomUUID(),
      });
      expect(other.status).toBe(201);
      const baseB = `/api/e3/projects/${other.body.project.id}`;
      const previewB = (
        await owner.call("POST", `${baseB}/submission-previews`, {
          requestKey: randomUUID(),
          source: ideaSubmissionSource("Projet solo B", content),
        })
      ).body.preview;
      await owner.call("POST", `${baseB}/submission-previews/${previewB.id}/confirm`, {
        sha256: previewB.sha256,
      });
      const sentB = await owner.call("POST", `${baseB}/requests`, {
        requestKey: randomUUID(),
        previewId: previewB.id,
        sha256: previewB.sha256,
      });
      expect(sentB.status).toBe(201);
      const pathB = `${baseB}/requests/${sentB.body.request.id}`;
      const triagedB = await owner.call("PUT", `${pathB}/triage`, {
        requestKey: randomUUID(),
        expectedVersion: sentB.body.request.version,
        channel: "application",
        risk: "low",
        priority: 0,
      });
      // A plan insert reads the mode under a share lock: while a switch holds the mode row, the
      // insert waits for it instead of stamping a mode about to change. Rolled back here.
      const switching = await solo.pool.connect();
      let plannedB: Awaited<ReturnType<typeof owner.call>> | undefined;
      try {
        await switching.query("BEGIN");
        await switching.query("UPDATE instance_mode SET mode='team'");
        const insert = owner
          .call("PUT", `${pathB}/plan`, {
            requestKey: randomUUID(),
            expectedVersion: triagedB.body.request.version,
            plan: {
              format: "e3-plan-v1",
              tasks: [
                {
                  key: "carnet",
                  title: "Ouvrir le carnet",
                  deliverable: "Une page",
                  criteria: ["Le carnet s’ouvre"],
                  dependencies: [],
                },
              ],
            },
          })
          .then((result) => {
            plannedB = result;
            return result;
          });
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(plannedB, "the plan insert did not wait for the switch").toBeUndefined();
        await switching.query("ROLLBACK");
        await insert;
      } finally {
        await switching.query("ROLLBACK").catch(() => {});
        switching.release();
      }
      expect(plannedB?.status).toBe(200);
      expect(plannedB?.body.request.decision).toMatchObject({ status: "none", solo: true });
      const ruledB = await owner.call("PUT", `${pathB}/decision-rule`, {
        requestKey: randomUUID(),
        expectedVersion: plannedB?.body.request.version,
        rule: {
          mode: "named",
          reviewerIds: [ownerId],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      });
      const approvedB = await owner.call("POST", `${pathB}/decisions`, {
        requestKey: randomUUID(),
        expectedVersion: ruledB.body.request.version,
        basisHash: ruledB.body.request.approvalBasisHash,
        choice: "approve",
        comment: "",
      });
      expect(approvedB.body.request.decision).toMatchObject({ status: "approved", solo: true });

      // D17: `solo:to-team` is one way. The solo start is then refused by the instance mode alone:
      // the database is still solo's own, with one owner and no credential account.
      await stop(second.child);
      expect(await soloToTeam({})).toEqual({ code: 1, stderr: "Switch to team mode refused.\n" });
      expect((await soloToTeam()).code).toBe(0);
      expect((await soloToTeam()).code).toBe(0);
      const modes = await solo.pool.query("SELECT mode FROM instance_mode");
      expect(modes.rows).toEqual([{ mode: "team" }]);
      // D24 fail closed: the solo owner's spend and pilot rights do not survive the switch; a team
      // grants them again through the normal flow. Its other rights stay.
      const rights = await solo.pool.query<{ capability: string }>(
        "SELECT DISTINCT capability FROM project_capabilities ORDER BY capability",
      );
      const kept = rights.rows.map((row) => row.capability);
      expect(kept).not.toContain("project.admit_metered_run");
      expect(kept).not.toContain("project.propose_pilot");
      expect(kept).toEqual(
        expect.arrayContaining(["project.read", "project.manage_workflow", "project.review_plans"]),
      );
      // Nor does the budget manager's right (D41): a team's operator grants it (D1).
      expect(
        await count(
          solo.pool,
          "SELECT count(*) FROM organization_memberships WHERE can_reconcile_budget",
        ),
      ).toBe(0);
      // Never back to solo, by an update or by removing the row, TRUNCATE included (0053).
      for (const statement of [
        "UPDATE instance_mode SET mode='solo'",
        "DELETE FROM instance_mode",
        "TRUNCATE instance_mode",
      ])
        await expect(solo.pool.query(statement), statement).rejects.toThrow(/team mode/);
      // A plan revision stays immutable but for losing solo status: never regained, nothing else.
      const planB = `request_id='${sentB.body.request.id}'`;
      for (const change of [
        `solo_decision=true WHERE ${planB}`,
        `solo_decision=false, sha256=repeat('0',64) WHERE revision=1 AND NOT ${planB}`,
      ])
        await expect(
          solo.pool.query(`UPDATE workflow_plans SET ${change}`),
          change,
        ).rejects.toThrow("Immutable workflow revision");
      const marker = await solo.pool.query(
        `SELECT pg_get_userbyid(d.datdba) AS owner, (SELECT count(*)::int FROM "user") AS users,
           (SELECT count(*)::int FROM account) AS accounts
         FROM pg_database d WHERE d.datname='crewmunk'`,
      );
      expect(marker.rows).toEqual([{ owner: "crewmunk_solo", users: 1, accounts: 0 }]);
      expect(
        await refusedLaunch({ CREWMUNK_DATABASE_URL: soloUrl, CREWMUNK_SOLO_DATA_DIR: dataDir }),
      ).toEqual({ code: 1, ready: false });

      // A new plan revision falls back to D16. shortcut: this in-process app skips the startup
      // refusal on purpose, as the team server that serves this database after the switch would.
      const token = randomBytes(32).toString("base64url");
      const team = buildApp(
        {
          databaseUrl: soloUrl,
          authSecret: randomBytes(32).toString("base64url"),
          apiOrigin: first.origin,
          webOrigin: first.origin,
          mode: "solo",
          soloLaunch: { accessTokenSha256: soloAccessDigest(token) },
        },
        undefined,
        {
          ...stagingWorkflowPaths(path.join(dataDir, "workflow")),
          simulationOnly: true,
          staging: true,
          solo: true,
        },
      );
      opened.push(team);
      const access = await team.inject(`/api/e1/local-access?token=${token}`);
      const cookie = String(access.headers["set-cookie"]).split(";", 1)[0] ?? "";
      const inject = async (method: "GET" | "PUT" | "POST", url: string, payload?: object) => {
        const response = await team.inject({
          method,
          url,
          headers: {
            cookie,
            "x-crewmunk-project-representation": "3",
            ...(method !== "GET" && { origin: first.origin, "x-crewmunk-csrf": "1" }),
          },
          ...(payload && { payload }),
        });
        return { status: response.statusCode, body: response.json() };
      };
      // Recorded decisions keep their effect: revision 1, decided and run, stays a solo decision.
      // Yet nothing new passes alone in team mode: no new rule or vote from the plan author.
      const before = await inject("GET", requestPath);
      expect(before.body.request.decision).toMatchObject({ status: "approved", solo: true });
      expect(before.body.request.currentDecisionEligibility).toEqual({
        canDecide: false,
        reason: "OWN_PLAN",
      });
      const rerule = await inject("PUT", `${requestPath}/decision-rule`, {
        requestKey: randomUUID(),
        expectedVersion: before.body.request.version,
        rule: {
          mode: "one_of",
          reviewerIds: [ownerId],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      });
      expect(rerule.status).toBe(403);
      expect(rerule.body).toMatchObject({ error: { code: "OWN_PLAN_RULE" } });
      // Fail closed: the switch took solo status from B, decided but never run, so nobody decides
      // it alone and the owner's rule is set aside.
      const afterB = (await inject("GET", pathB)).body.request;
      expect(afterB.decision).toEqual({
        status: "none",
        waitingOn: "other_manager_grant",
        resolutionOwnerId: ownerId,
        ruleSetByAuthor: true,
      });
      expect(afterB.planHistory).toEqual([expect.not.objectContaining({ solo: true })]);
      // UI-FLOW U1: the identical plan is no no-op here, since revision 1's solo decision no
      // longer holds in team mode; saving it writes revision 2.
      const replanned = await inject("PUT", `${requestPath}/plan`, {
        requestKey: randomUUID(),
        expectedVersion: before.body.request.version,
        plan: {
          format: "e3-plan-v1",
          tasks: [
            {
              key: "liste",
              title: "Afficher la liste",
              deliverable: "Une page",
              criteria: ["La liste s’affiche"],
              dependencies: [],
            },
          ],
        },
      });
      expect(replanned.status).toBe(200);
      const after = replanned.body.request;
      expect(after.decision).toEqual({
        status: "none",
        waitingOn: "other_manager_grant",
        resolutionOwnerId: ownerId,
        ruleSetByAuthor: true,
      });
      expect(after.currentDecisionEligibility).toEqual({
        canDecide: false,
        reason: "RULE_SET_BY_AUTHOR",
      });
      // API-S5-1 (D16): in team mode the author's own plan never waits on the author.
      const teamQueue = (await inject("GET", `${base}/requests`)).body.requests.map(
        (row: { reviewQueue?: string | null }) => row.reviewQueue,
      );
      expect(teamQueue, "API-S5-1 team author").toEqual(["waiting_on_others"]);
      expect(after.planHistory).toEqual([
        expect.objectContaining({ revision: 1, solo: true }),
        expect.not.objectContaining({ solo: true }),
      ]);
      // The old revision keeps its solo decision and its run.
      expect(after.decisions).toEqual([
        expect.objectContaining({ choice: "approve", invalidated: true, solo: true }),
      ]);
      expect(after.runs).toEqual([expect.objectContaining({ id: run.id, state: "simulated" })]);
      const refusedVote = await inject("POST", `${requestPath}/decisions`, {
        requestKey: randomUUID(),
        expectedVersion: after.version,
        basisHash: "0".repeat(64),
        choice: "approve",
        comment: "",
      });
      // As in team mode, the author's own vote meets the self-review refusal first.
      expect(refusedVote.status).toBe(403);
      expect(refusedVote.body).toMatchObject({ error: { code: "SELF_REVIEW_FORBIDDEN" } });
      const refusedRule = await inject("PUT", `${requestPath}/decision-rule`, {
        requestKey: randomUUID(),
        expectedVersion: after.version,
        rule: {
          mode: "named",
          reviewerIds: [ownerId],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      });
      expect(refusedRule.status).toBe(403);
      expect(refusedRule.body).toMatchObject({ error: { code: "OWN_PLAN_RULE" } });
      // The default cap reads as before but is no longer the former owner's to change.
      const capRoute = `${base}/organization-default-cap`;
      expect((await inject("GET", capRoute)).body).toMatchObject({ canEdit: false });
      const capChange = await inject("PUT", capRoute, { defaultCapCents: 30000 });
      expect(capChange.status).toBe(403);
      expect(capChange.body).toMatchObject({ error: { code: "FORBIDDEN" } });
      await team.close();

      // Control: with the mode row alone removed (by the table owner, triggers off), the same
      // database starts again.
      await solo.pool.query(
        "BEGIN; ALTER TABLE instance_mode DISABLE TRIGGER USER; TRUNCATE instance_mode; ALTER TABLE instance_mode ENABLE TRIGGER USER; COMMIT",
      );
      const control = await launch(dataDir, port);
      await stop(control.child);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("solo budget manager (D41 point 2, owner's « 2 - oui »)", () => {
  test("the owner changes the default and, as their own operator, raises the cap in force; never the EUR 4.50 account cap", async () => {
    const dataDir = await privateTemp("crewmunk-solo-budget-");
    try {
      const started = await launch(dataDir, await freePort());
      const owner = browser(started.origin);
      expect((await owner.access(started.token)).status).toBe(303);
      const { body: organizations } = await owner.call("GET", "/api/e3/idea/organizations");
      const organizationId = organizations.organizations[0].id as string;
      const created = await owner.call("POST", "/api/e3/idea/projects", {
        organizationId,
        name: "Budget solo",
        requestKey: randomUUID(),
        content: {
          audience: "Moi",
          objective: "Dépenser peu",
          result: "Un plafond",
          criteria: ["Il tient"],
        },
      });
      expect(created.status).toBe(201);
      const projectId = created.body.project.id as string;
      const route = `/api/e3/projects/${projectId}/organization-default-cap`;
      const answer = (defaultCapCents: number, organizationCapCents: number | null) => ({
        status: 200,
        body: {
          defaultCapCents,
          canEdit: true,
          organizationCapCents,
          organizationCapState: organizationCapCents === null ? "none" : "in_force",
        },
      });
      expect(await owner.call("GET", route)).toEqual(answer(20000, null));
      // No organisation cap yet: only the setting changes.
      expect(await owner.call("PUT", route, { defaultCapCents: 25000 })).toEqual(
        answer(25000, null),
      );

      // The project is bound under drain as an operator does it (0037, 0061): the organisation cap
      // comes from the setting, the account cap is the pinned Go cap, EUR 4.50 (D14, D25).
      const solo = createDatabase(soloUrl, true);
      opened.push({ close: () => solo.pool.end() });
      const projectCap = randomUUID();
      const goAccount = randomUUID();
      await setExecutionDrain(solo.pool, true);
      try {
        await solo.pool.query(
          `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
           VALUES ($1,'project',$2,500000000),($3,'account',gen_random_uuid(),$4)`,
          [projectCap, projectId, goAccount, GO_PILOT_ACCOUNT_CAP_MICROS.toString()],
        );
        await solo.pool.query(
          `INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id)
           VALUES (gen_random_uuid(),$1,$2,$3)`,
          [projectId, projectCap, goAccount],
        );
      } finally {
        await setExecutionDrain(solo.pool, false);
      }
      const micros = async (id: string) =>
        (
          await solo.pool.query(
            "SELECT limit_micros::text AS m FROM workflow_budget_caps WHERE id=$1",
            [id],
          )
        ).rows[0]?.m;
      const {
        rows: [orgCap],
      } = await solo.pool.query("SELECT id FROM workflow_budget_caps WHERE scope='organization'");
      expect(await micros(orgCap.id)).toBe("250000000");
      const draining = async () =>
        (await solo.pool.query("SELECT draining FROM execution_maintenance")).rows[0].draining;
      const events = async () =>
        (
          await solo.pool.query(
            `SELECT payload FROM outbox_events WHERE type='organization.default_cap_set'
             ORDER BY created_at,id`,
          )
        ).rows.map((row) => row.payload);

      // The raise: the solo person is their own operator, so the cap in force follows it.
      expect(await owner.call("PUT", route, { defaultCapCents: 40000 })).toEqual(
        answer(40000, 40000),
      );
      expect(await micros(orgCap.id)).toBe("400000000");
      // The drain was this change's own: admissions are open again at once.
      expect(await draining()).toBe(false);
      expect(await events()).toEqual([
        { organizationId, previous: "20000", value: "25000" },
        {
          organizationId,
          previous: "25000",
          value: "40000",
          organizationCap: { id: orgCap.id, previous: "25000", value: "40000" },
        },
      ]);
      // Hard limit: the Go account cap and the project cap keep theirs, and admission still stops
      // the shared Go account at EUR 4.50.
      expect(GO_PILOT_ACCOUNT_CAP_MICROS).toBe(4_500_000n);
      expect(await micros(goAccount)).toBe("4500000");
      expect(await micros(projectCap)).toBe("500000000");
      const c = await solo.pool.connect();
      try {
        const refuse = await sharedBudgetProjection(c, projectId);
        expect(refuse?.(450)).toBeNull();
        expect(refuse?.(451)).toBe("SHARED_BUDGET_EXHAUSTED");
      } finally {
        c.release();
      }

      const unchanged = async () => {
        expect(await micros(orgCap.id)).toBe("400000000");
        expect((await owner.call("GET", route)).body).toMatchObject({ defaultCapCents: 40000 });
        expect(await events()).toHaveLength(2);
        expect(await draining()).toBe(false);
      };
      // Something in flight holds a row the raise needs: busy at once, never a wait, no change.
      const busyWhile = async (sql: string, values: unknown[] = []) => {
        const holder = await solo.pool.connect();
        try {
          await holder.query("BEGIN");
          await holder.query(sql, values);
          const put = owner.call("PUT", route, { defaultCapCents: 50000 });
          const first = await Promise.race([
            put,
            new Promise<"blocked">((resolve) => setTimeout(() => resolve("blocked"), 3000)),
          ]);
          await holder.query("ROLLBACK");
          expect(first, sql).not.toBe("blocked");
          const busy = first === "blocked" ? await put : first;
          expect(busy.status).toBe(409);
          expect(busy.body.error.code).toBe("CAPACITY_BUSY");
        } finally {
          await holder.query("ROLLBACK").catch(() => {});
          holder.release();
        }
        await unchanged();
      };
      // An admission in flight holds the maintenance row.
      await busyWhile("SELECT draining FROM execution_maintenance WHERE singleton FOR SHARE");
      // An Iris reply being admitted holds the organisation cap (as in ADV-05).
      await busyWhile("SELECT 1 FROM workflow_budget_caps WHERE id=$1 FOR NO KEY UPDATE", [
        orgCap.id,
      ]);
      // A `solo:to-team` in flight holds the mode row.
      await busyWhile("SELECT 1 FROM instance_mode FOR UPDATE");
      // Work in flight (a held execution slot): the cap's own drain guard refuses (0037, 0039).
      const slot = (sql: string) =>
        solo.pool.query(`BEGIN; SET LOCAL session_replication_role=replica; ${sql}; COMMIT`);
      await slot(
        `INSERT INTO workflow_reservations(resource,run_id,lease_generation,lease_owner,lease_until)
         VALUES ('local-simulation',gen_random_uuid(),1,gen_random_uuid(),now()+interval '1 hour')`,
      );
      try {
        const busy = await owner.call("PUT", route, { defaultCapCents: 50000 });
        expect(busy.status).toBe(409);
        expect(busy.body.error.code).toBe("CAPACITY_BUSY");
      } finally {
        await slot("DELETE FROM workflow_reservations WHERE resource='local-simulation'");
      }
      await unchanged();
      // Under an operator's drain, a raise leaves the drain as it found it.
      await setExecutionDrain(solo.pool, true);
      try {
        expect(await owner.call("PUT", route, { defaultCapCents: 45000 })).toEqual(
          answer(45000, 45000),
        );
        expect(await draining()).toBe(true);
      } finally {
        await setExecutionDrain(solo.pool, false);
      }
      // A lowering follows as in a team, with no drain.
      expect(await owner.call("PUT", route, { defaultCapCents: 30000 })).toEqual(
        answer(30000, 30000),
      );
      expect(await micros(orgCap.id)).toBe("300000000");
      // A cap in force below the setting (one an operator lowered, or provisioned before 0061):
      // saving the same amount raises it, since solo has no operator to wait for.
      await solo.pool.query("UPDATE workflow_budget_caps SET limit_micros=50000000 WHERE id=$1", [
        orgCap.id,
      ]);
      expect(await owner.call("GET", route)).toEqual(answer(30000, 5000));
      expect(await owner.call("PUT", route, { defaultCapCents: 30000 })).toEqual(
        answer(30000, 30000),
      );
      expect(await micros(orgCap.id)).toBe("300000000");
      const recorded = await events();
      expect(recorded.at(-1)).toEqual({
        organizationId,
        previous: "30000",
        value: "30000",
        organizationCap: { id: orgCap.id, previous: "5000", value: "30000" },
      });
      // The same amount with nothing to raise records nothing more.
      expect(await owner.call("PUT", route, { defaultCapCents: 30000 })).toEqual(
        answer(30000, 30000),
      );
      expect(await events()).toHaveLength(recorded.length);
      expect(await micros(goAccount)).toBe("4500000");
      await stop(started.child);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 60_000);
});

const privateTemp = async (prefix: string) => realpath(await mkdtemp(path.join(tmpdir(), prefix)));
const migrations = async (pool: { query: typeof admin.pool.query }) =>
  count(pool, "SELECT count(*) FROM drizzle.__drizzle_migrations");

describe("solo refuses a database it may not own, before any change", () => {
  test("a team database (not created by solo) with a credential account", async () => {
    const team = await freshSoloDatabase();
    const user = randomUUID();
    await team.pool.query(
      `INSERT INTO "user" (id,name,email,updated_at) VALUES ($1,'Member','member@team.invalid',now())`,
      [user],
    );
    await team.pool.query(
      "INSERT INTO account (id,account_id,provider_id,user_id,password,updated_at) VALUES ($1,$2,'credential',$2,'hash',now())",
      [randomUUID(), user],
    );
    const before = await migrations(team.pool);
    const dataDir = await privateTemp("crewmunk-solo-team-");
    try {
      const result = await refusedLaunch({
        CREWMUNK_DATABASE_URL: soloUrl,
        CREWMUNK_SOLO_DATA_DIR: dataDir,
      });
      expect(result).toEqual({ code: 1, ready: false });
      expect(await migrations(team.pool)).toBe(before);
      expect(await count(team.pool, "SELECT count(*) FROM session")).toBe(0);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("an empty database solo did not create", async () => {
    await admin.pool.query("CREATE DATABASE crewmunk");
    const dataDir = await privateTemp("crewmunk-solo-empty-");
    try {
      const result = await refusedLaunch({
        CREWMUNK_DATABASE_URL: soloUrl,
        CREWMUNK_SOLO_DATA_DIR: dataDir,
      });
      expect(result).toEqual({ code: 1, ready: false });
      const empty = createDatabase(soloUrl, true);
      opened.push({ close: () => empty.pool.end() });
      const { rows } = await empty.pool.query(
        "SELECT to_regclass('drizzle.__drizzle_migrations') IS NULL AS untouched",
      );
      expect(rows).toEqual([{ untouched: true }]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("its own database, once a credential account appears, keeps its pending migration", async () => {
    const dataDir = await privateTemp("crewmunk-solo-pending-");
    try {
      const first = await launch(dataDir, await freePort());
      await stop(first.child);
      const solo = createDatabase(soloUrl, true);
      opened.push({ close: () => solo.pool.end() });
      // Undo the last migration (0056) so that a migration would run and succeed.
      await solo.pool.query(
        `DROP TRIGGER chat_drafts_shared_kept ON chat_drafts;
         DROP FUNCTION chat_drafts_shared_kept();
         DROP TABLE project_member_labels;
         ALTER TABLE projects DROP COLUMN phase, DROP COLUMN formal_approval_roles,
           DROP COLUMN formal_approval_roles_revision;
         ALTER TABLE workflow_plans DROP COLUMN phase`,
      );
      await solo.pool.query(
        "DELETE FROM drizzle.__drizzle_migrations WHERE id=(SELECT max(id) FROM drizzle.__drizzle_migrations)",
      );
      const before = await migrations(solo.pool);
      await solo.pool.query(
        `INSERT INTO account (id,account_id,provider_id,user_id,password,updated_at)
         SELECT $1,id,'credential',id,'hash',now() FROM "user"`,
        [randomUUID()],
      );
      const result = await refusedLaunch({
        CREWMUNK_DATABASE_URL: soloUrl,
        CREWMUNK_SOLO_DATA_DIR: dataDir,
      });
      expect(result).toEqual({ code: 1, ready: false });
      expect(await migrations(solo.pool)).toBe(before);
      const { rows } = await solo.pool.query(
        "SELECT to_regclass('project_member_labels') IS NULL AS pending",
      );
      expect(rows).toEqual([{ pending: true }]);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("solo data directory and PostgreSQL lifecycle", () => {
  test("refuses a data directory with a shell metacharacter, before creating it", async () => {
    const parent = await privateTemp("crewmunk-solo-shell-");
    try {
      for (const name of ["data$dir", "data%dir", 'data"dir', "data`dir"]) {
        const dataDir = path.join(parent, name);
        const result = await refusedLaunch({
          CREWMUNK_DATABASE_URL: soloUrl,
          CREWMUNK_SOLO_DATA_DIR: dataDir,
        });
        expect(result, name).toEqual({ code: 1, ready: false });
        await expect(stat(dataDir), name).rejects.toThrow();
      }
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  // Stand-ins for initdb, pg_ctl and postgres: they record each call; pg_ctl start always times
  // out, pg_ctl status reports no server unless FAKE_PG_STATUS=0 (a server left running), and
  // postgres reports major 18, the major initdb writes.
  async function fakePostgres(root: string) {
    const bin = path.join(root, "bin");
    await mkdir(bin, { mode: 0o700 });
    await writeFile(
      path.join(bin, "initdb"),
      `#!/bin/sh
while [ $# -gt 0 ]; do if [ "$1" = "-D" ]; then D="$2"; fi; shift; done
echo "initdb $D" >> "$FAKE_POSTGRES_LOG"
mkdir -p "$D" && echo 18 > "$D/PG_VERSION"
exit "\${FAKE_INITDB_EXIT:-0}"
`,
    );
    await writeFile(
      path.join(bin, "pg_ctl"),
      `#!/bin/sh
echo "pg_ctl $*" >> "$FAKE_POSTGRES_LOG"
case " $* " in *" start "*) exit 1;; *" status "*) exit "\${FAKE_PG_STATUS:-3}";; esac
exit 0
`,
    );
    await writeFile(path.join(bin, "postgres"), "#!/bin/sh\necho 'postgres (PostgreSQL) 18.7'\n");
    for (const name of ["initdb", "pg_ctl", "postgres"]) await chmod(path.join(bin, name), 0o700);
    return bin;
  }

  // A launch expected to refuse: its exit code and what it printed on stderr.
  async function refusedWithReason(env: Record<string, string>) {
    const child = spawnSolo({ PORT: String(await freePort()), ...env });
    let stderr = "";
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    const [code] = await once(child, "exit");
    return { code, stderr: stderr.trim() };
  }

  test("names the step that refused: a relative PostgreSQL bin dir is not the data dir", async () => {
    const root = await privateTemp("crewmunk-solo-bin-");
    try {
      const dataDir = path.join(root, "data");
      expect(
        await refusedWithReason({
          CREWMUNK_PG_BIN_DIR: "postgres/bin",
          CREWMUNK_SOLO_DATA_DIR: dataDir,
        }),
      ).toEqual({ code: 1, stderr: "Solo start refused (pg-bin)." });
      // The data dir itself was fine and is already created, private.
      expect((await stat(dataDir)).mode & 0o777).toBe(0o700);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("retries a half-done initdb, stops a postmaster that pg_ctl -w gave up on, and an orphan", async () => {
    const root = await privateTemp("crewmunk-solo-pg-");
    try {
      const bin = await fakePostgres(root);
      const dataDir = path.join(root, "data");
      const log = path.join(root, "calls.log");
      const env = {
        CREWMUNK_PG_BIN_DIR: bin,
        CREWMUNK_SOLO_DATA_DIR: dataDir,
        FAKE_POSTGRES_LOG: log,
      };
      // Each refusal names its step and the error's code on stderr, never its message.
      expect(await refusedWithReason({ ...env, FAKE_INITDB_EXIT: "1" })).toEqual({
        code: 1,
        stderr: "Solo start refused (initdb, 1).",
      });
      // A failed initdb leaves no cluster behind, so the next start runs it again.
      await expect(stat(path.join(dataDir, "pg18"))).rejects.toThrow();
      expect(await refusedWithReason(env)).toEqual({
        code: 1,
        stderr: "Solo start refused (postgres-start, 1).",
      });
      expect((await stat(path.join(dataDir, "pg18", "PG_VERSION"))).isFile()).toBe(true);
      // A postmaster left running on the data dir (a killed launch) is stopped before the start.
      expect(await refusedWithReason({ ...env, FAKE_PG_STATUS: "0" })).toEqual({
        code: 1,
        stderr: "Solo start refused (postgres-start, 1).",
      });
      // Review 2: a postmaster.pid that pg_ctl status does not see as a running server belongs to
      // a server this start did not launch; its failed start never stops it.
      await writeFile(path.join(dataDir, "pg18", "postmaster.pid"), "1\n", { mode: 0o600 });
      expect(await refusedWithReason(env)).toEqual({
        code: 1,
        stderr: "Solo start refused (postgres-start, 1).",
      });
      const calls = (await readFile(log, "utf8")).trim().split("\n");
      const pgdata = path.join(dataDir, "pg18");
      // initdb only ever writes the pending sibling, never pg18 itself.
      expect(calls.slice(0, 2)).toEqual([
        `initdb ${path.join(dataDir, "pg18.init")}`,
        `initdb ${path.join(dataDir, "pg18.init")}`,
      ]);
      const pgCtl = calls.slice(2).map((call) => {
        expect(call.startsWith(`pg_ctl -D ${pgdata} `), call).toBe(true);
        return call.split(" ").at(-1);
      });
      expect(pgCtl).toEqual([
        // Second launch: no server running, start gives up, the half-started one is stopped.
        "status",
        "start",
        "stop",
        // Third launch: the orphan is stopped first, then the same start and stop.
        "status",
        "stop",
        "start",
        "stop",
        // Fourth launch: a postmaster.pid was there before the start, so no stop follows it.
        "status",
        "start",
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("solo database role", () => {
  test("refuses a crewmunk_solo role that holds or grants a membership, before any change", async () => {
    const dataDir = await privateTemp("crewmunk-solo-member-");
    try {
      for (const grant of [
        "GRANT pg_read_all_data TO crewmunk_solo",
        "GRANT crewmunk_solo TO crewmunk_solo_peer",
      ]) {
        await admin.pool.query("DROP ROLE IF EXISTS crewmunk_solo_peer");
        await admin.pool.query("DROP ROLE IF EXISTS crewmunk_solo");
        await admin.pool.query("CREATE ROLE crewmunk_solo LOGIN");
        await admin.pool.query("CREATE ROLE crewmunk_solo_peer");
        await admin.pool.query(grant);
        const result = await refusedLaunch({
          CREWMUNK_DATABASE_URL: soloUrl,
          CREWMUNK_SOLO_DATA_DIR: dataDir,
        });
        expect(result, grant).toEqual({ code: 1, ready: false });
        const { rows } = await admin.pool.query(
          `SELECT (SELECT count(*)::int FROM pg_database WHERE datname='crewmunk') AS databases,
             (SELECT rolpassword IS NULL FROM pg_authid WHERE rolname='crewmunk_solo') AS untouched`,
        );
        expect(rows, grant).toEqual([{ databases: 0, untouched: true }]);
      }
    } finally {
      await admin.pool.query("DROP ROLE IF EXISTS crewmunk_solo_peer");
      await admin.pool.query("DROP ROLE IF EXISTS crewmunk_solo");
      await rm(dataDir, { recursive: true, force: true });
    }
  });

  test("sets the role password as a SCRAM verifier, never as the password itself", async () => {
    const sent: string[] = [];
    // Every statement the setup sends goes through this prototype (one pg module instance).
    const proto = Object.getPrototypeOf(admin.pool) as { query: (...args: unknown[]) => unknown };
    const original = proto.query;
    proto.query = function (this: unknown, ...args: unknown[]) {
      sent.push(JSON.stringify(args));
      return original.apply(this, args);
    };
    let url: string;
    try {
      url = await prepareSoloDatabase(soloUrl);
    } finally {
      proto.query = original;
    }
    const password = decodeURIComponent(new URL(url).password);
    expect(sent.some((statement) => statement.includes("ROLE crewmunk_solo"))).toBe(true);
    expect(sent.join("\n")).not.toContain(password);
    const { rows } = await admin.pool.query(
      "SELECT rolpassword LIKE 'SCRAM-SHA-256$4096:%' AS scram FROM pg_authid WHERE rolname='crewmunk_solo'",
    );
    expect(rows).toEqual([{ scram: true }]);
    // The verifier is the password's: the owner signs in with it.
    const owner = createDatabase(url, true);
    try {
      expect((await owner.pool.query("SELECT current_user AS role")).rows).toEqual([
        { role: "crewmunk_solo" },
      ]);
    } finally {
      await owner.pool.end();
    }
  });

  test("drops the superuser URL from its environment once set up", async () => {
    const dataDir = await privateTemp("crewmunk-solo-env-");
    const probe = path.join(dataDir, "probe.mjs");
    await writeFile(
      probe,
      `process.on("SIGUSR2", () => process.stderr.write(JSON.stringify({ superuser: process.env.CREWMUNK_DATABASE_URL ?? null }) + "\\n"));\n`,
    );
    try {
      const child = spawnSolo({
        CREWMUNK_DATABASE_URL: soloUrl,
        CREWMUNK_SOLO_DATA_DIR: dataDir,
        PORT: String(await freePort()),
        NODE_OPTIONS: `--import=${pathToFileURL(probe).href}`,
      });
      for await (const line of createInterface({
        input: child.stdout as NonNullable<typeof child.stdout>,
      }))
        if (line.includes("solo-ready")) break;
      const errors = createInterface({ input: child.stderr as NonNullable<typeof child.stderr> });
      child.kill("SIGUSR2");
      // Node may print its own warnings on stderr first.
      for await (const line of errors) {
        if (!line.startsWith("{")) continue;
        expect(JSON.parse(line)).toEqual({ superuser: null });
        break;
      }
      await stop(child);
    } finally {
      await rm(dataDir, { recursive: true, force: true });
    }
  }, 30_000);
});
