// D34 harness choice (ADR-016, D56 answer 3), on the server:
// - the project's default harness and the harnesses a plan task may name are set with
//   project.manage_access only, among qualified profiles only, and audited;
// - a plan task's harness is checked at plan save against both; each plan revision keeps the
//   default in force when it was written, Pi once it is qualified unless a manager chose another;
// - admission, by a person or by the scheduler, runs a task only on its planned harness: refused
//   when that profile is withdrawn, never run on another; the scheduler stops fetching a plan whose
//   remaining tasks it cannot run, so it does not retry it every 2 s.
// Every case runs in a project of its own. The registry keeps every row (0064): each profile this
// suite qualifies is disabled after its case, so no later suite sees a qualified Pi. Requests are
// cancelled as soon as their ids are known, so none is left for a later scheduler.
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  E3ErrorDetails,
  E3ErrorMessages,
  type E3PlanPayload,
  type E3RequestDto,
} from "@crewmunk/contracts";
import { afterAll, afterEach, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { WorkflowAdmissions } from "../../apps/api/dist/workflow/admissions.js";
import {
  RECIPE_EXECUTOR_PROTOCOL,
  type RecipeExecutor,
} from "../../apps/api/dist/workflow/worker.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";

const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
let app: ReturnType<typeof buildApp> | undefined;
let origin = "";
const executor: RecipeExecutor = {
  protocol: RECIPE_EXECUTOR_PROTOCOL,
  run: async ({ task }) => ({ text: task.deliverable, costCents: 0 }),
};
async function start() {
  app = buildApp(
    context,
    { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
    { ...context, simulationOnly: true, executor },
  );
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
}
async function stop() {
  await app?.close();
  app = undefined;
}
// Representation 3 (the current client) unless another is named; "" is representation 2.
function call(cookie: string, method: string, url: string, body?: unknown, representation = "3") {
  return fetch(origin + url, {
    method,
    headers: {
      cookie,
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...(representation && { "x-crewmunk-project-representation": representation }),
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function login(who: "a" | "b" | "c") {
  const response = await call("", "POST", "/api/e1/login", {
    email: fixture.identities[who].email,
    password: fixture.identities[who].password,
  });
  expect(response.status).toBe(200);
  return response.headers
    .getSetCookie()
    .map((x) => x.split(";", 1)[0])
    .join("; ");
}
async function refusal(response: Response | Promise<Response>) {
  const result = await response;
  return { status: result.status, error: (await result.json()).error };
}

const releases: (() => Promise<unknown>)[] = [];
const qualified: string[] = [];
const disable = (profileSha256: string) =>
  pool.query(
    "UPDATE execution_profiles SET disabled_at=clock_timestamp() WHERE profile_sha256=$1 AND disabled_at IS NULL",
    [profileSha256],
  );
// A qualified profile of this suite's own model; returns its disable.
async function qualify(harness: "pi" | "opencode") {
  const profileSha256 = createHash("sha256").update(randomUUID()).digest("hex");
  await pool.query(
    `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
     VALUES($1,$2,$3,$4,$5,'evidence/d34/QUALIFIED_RESULT.json')`,
    [
      profileSha256,
      harness === "pi" ? "pi-go-qualification" : "e4-go-pilot",
      harness,
      `d34-${harness}`,
      harness === "pi" ? "not_applicable" : "low",
    ],
  );
  qualified.push(profileSha256);
  return () => disable(profileSha256);
}
afterEach(async () => {
  try {
    for (const profileSha256 of qualified.splice(0)) await disable(profileSha256);
    if (releases.length && !app) await start();
    for (const release of releases.splice(0)) await release().catch(() => undefined);
  } finally {
    await setExecutionDrain(pool, false);
    await stop();
  }
});
afterAll(() => pool.end());

// a manages access and the workflow and admits; b reviews; c edits plans (and sets the D16 rule)
// but does not manage access.
async function freshProject() {
  const organizationId = randomUUID();
  const projectId = randomUUID();
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'D34 harness fixture')", [
    organizationId,
  ]);
  await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'D34 harness')", [
    projectId,
    organizationId,
  ]);
  for (const [who, rights] of [
    [
      "a",
      [
        "project.read",
        "project.submit_requests",
        "project.manage_access",
        "project.manage_workflow",
        "project.review_plans",
        "project.admit_recipe",
      ],
    ],
    ["b", ["project.read", "project.review_plans"]],
    ["c", ["project.read", "project.manage_workflow"]],
  ] as const) {
    const user = fixture.identities[who].id;
    await pool.query(
      "INSERT INTO organization_memberships(organization_id,user_id) VALUES($1,$2)",
      [organizationId, user],
    );
    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      projectId,
      user,
    ]);
    for (const right of rights)
      await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3)", [
        projectId,
        user,
        right,
      ]);
  }
  return projectId;
}
async function setHarness(
  projectId: string,
  defaultHarness: "pi" | "opencode" | null,
  allowed: ("pi" | "opencode")[],
  who: "a" | "c" = "a",
) {
  return call(await login(who), "PUT", `/api/e1/projects/${projectId}/harness`, {
    defaultHarness,
    allowed,
  });
}

type Open = { a: string; R: string; r: E3RequestDto };
// A triaged request whose rule c set (D16), registered for release as soon as its id is known.
async function submitted(projectId: string): Promise<Open> {
  const a = await login("a");
  const P = `/api/e3/projects/${projectId}`;
  const pre = await call(a, "POST", `${P}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      title: "Choix du harness",
      objective: "Exécuter sur le harness choisi",
      result: "Reçu",
      criteria: ["Sans repli"],
      impacts: "",
      target: { kind: "unqualified" },
    },
  });
  expect(pre.status).toBe(201);
  const { preview } = await pre.json();
  await call(a, "POST", `${P}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const created = await call(a, "POST", `${P}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(created.status).toBe(201);
  const { request } = await created.json();
  const open: Open = { a, R: `${P}/requests/${request.id}`, r: request };
  releases.push(() => close(open));
  const c = await login("c");
  for (const [who, suffix, body] of [
    [a, "triage", { channel: "application", risk: "low", priority: 1 }],
    [
      c,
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
    ],
  ] as const) {
    const response = await call(who, "PUT", `${open.R}/${suffix}`, {
      requestKey: randomUUID(),
      expectedVersion: open.r.version,
      ...body,
    });
    expect(response.status, suffix).toBe(200);
    open.r = (await response.json()).request;
  }
  return open;
}
// Cancels its queued runs, then the request, at their current versions.
async function close(open: Open) {
  const read = async (): Promise<E3RequestDto> =>
    (await (await call(open.a, "GET", open.R)).json()).request;
  for (const run of (await read()).runs)
    if (run.state === "queued" || run.state === "running")
      await call(open.a, "POST", `${open.R}/runs/${run.id}/cancel`, { requestKey: randomUUID() });
  const request = await read();
  if (request.state !== "cancelled")
    await call(open.a, "POST", `${open.R}/cancel`, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
    });
}
function task(key: string, harness?: "pi" | "opencode", maxCostEur?: number) {
  return {
    key,
    title: key,
    deliverable: key,
    criteria: [key],
    dependencies: [],
    ...(maxCostEur === undefined ? {} : { maxCostEur }),
    ...(harness && { harness }),
  } as E3PlanPayload["tasks"][number];
}
async function planned(open: Open, tasks: E3PlanPayload["tasks"], budgetEur?: number) {
  const response = await call(open.a, "PUT", `${open.R}/plan`, {
    requestKey: randomUUID(),
    expectedVersion: open.r.version,
    plan: { format: "e3-plan-v1", tasks, ...(budgetEur === undefined ? {} : { budgetEur }) },
  });
  if (response.status === 200) open.r = (await response.clone().json()).request;
  return response;
}
async function approved(open: Open) {
  const response = await call(await login("b"), "POST", `${open.R}/decisions`, {
    requestKey: randomUUID(),
    expectedVersion: open.r.version,
    basisHash: open.r.approvalBasisHash,
    choice: "approve",
    comment: "",
  });
  expect(response.status).toBe(201);
  open.r = (await response.json()).request;
}
async function admit(open: Open, taskKey: string, representation = "3") {
  const { request } = await (await call(open.a, "GET", open.R)).json();
  return call(
    open.a,
    "POST",
    `${open.R}/tasks/${taskKey}/runs`,
    {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      basisHash: request.approvalBasisHash,
      planRevision: request.plan.revision,
    },
    representation,
  );
}
const runsOf = async (requestId: string) =>
  (
    await pool.query(
      "SELECT task_key,state FROM workflow_runs WHERE request_id=$1 ORDER BY queued_at",
      [requestId],
    )
  ).rows.map((row) => [row.task_key, row.state]);
// Admission needs a free execution slot first; an unresolved run left by an earlier suite would
// refuse it as CAPACITY_BUSY before the harness is even read.
const freeSlots = async () =>
  (
    await pool.query(`SELECT 1 FROM workflow_execution_slots slot WHERE NOT EXISTS (
      SELECT 1 FROM workflow_reservations held WHERE held.resource=slot.resource)`)
  ).rowCount;
const revisionHarnesses = async (requestId: string) =>
  (
    await pool.query(
      "SELECT revision,harness FROM workflow_plans WHERE request_id=$1 ORDER BY revision",
      [requestId],
    )
  ).rows.map((row) => [row.revision, row.harness]);
// The scheduler's own candidate list, read through its own query on a client of this test; it
// stops at the first transaction, so no plan is admitted from here.
async function candidates() {
  const client = await pool.connect();
  const seen: string[] = [];
  const probe = {
    async query(sql: string, values?: unknown[]) {
      if (sql === "BEGIN") throw new Error("probe: candidates read");
      const result = await client.query(sql, values);
      if (sql.includes("p.delegated_generation AS generation"))
        seen.push(...result.rows.map((row: { requestId: string }) => row.requestId));
      return result;
    },
  };
  try {
    await new WorkflowAdmissions({} as never, {} as never, {} as never)
      .schedule(probe as never, () => undefined)
      .catch((error: Error) => {
        if (error.message !== "probe: candidates read") throw error;
      });
  } finally {
    client.release();
  }
  return seen;
}

it("D34-SETTINGS-01 only an access manager sets the harnesses, qualified ones only, audited", async () => {
  await start();
  const p = await freshProject();
  const url = `/api/e1/projects/${p}/harness`;
  const [a, c] = [await login("a"), await login("c")];
  const read = async (cookie: string) => {
    const response = await call(cookie, "GET", url);
    expect(response.status).toBe(200);
    return response.json();
  };
  // Nothing set: the product's default. No Pi profile is qualified, so a new revision names no
  // harness and runs this instance's own profile (OpenCode). Every member reads it.
  const before = await read(c);
  expect(before).toMatchObject({
    defaultHarness: null,
    allowed: [],
    current: null,
    canManage: false,
  });
  expect(before.profiles.some((x: { harness: string }) => x.harness === "pi")).toBe(false);
  expect((await read(a)).canManage).toBe(true);
  // Only qualified profiles can be listed: Pi is not qualified yet.
  expect(await refusal(setHarness(p, "pi", ["pi"]))).toEqual({
    status: 422,
    error: { code: "PROFILE_UNAVAILABLE", message: E3ErrorDetails.HARNESS_NOT_ALLOWED.message },
  });
  expect(await refusal(setHarness(p, null, ["pi"]))).toMatchObject({ status: 422 });
  await qualify("pi");
  // A plan editor who does not manage access cannot set it.
  expect(await refusal(setHarness(p, "pi", ["pi"], "c"))).toMatchObject({
    status: 403,
    error: { code: "FORBIDDEN" },
  });
  expect(
    (await call(a, "PUT", url, { defaultHarness: "claude", allowed: [] })).status,
    "an unknown harness",
  ).toBe(400);
  const set = await setHarness(p, "pi", ["pi", "pi"]);
  expect(set.status).toBe(200);
  expect(await set.json()).toMatchObject({
    defaultHarness: "pi",
    allowed: ["pi"],
    current: "pi",
    canManage: true,
  });
  expect((await read(c)).profiles).toContainEqual(
    expect.objectContaining({ harness: "pi", model: "d34-pi", effort: "not_applicable" }),
  );
  // Repeating it changes nothing and writes nothing; back to the product's default is a change.
  expect((await setHarness(p, "pi", ["pi"])).status).toBe(200);
  expect((await setHarness(p, null, [])).status).toBe(200);
  const audit = async (representation: string) =>
    (
      await (
        await call(a, "GET", `/api/e1/projects/${p}/access-audit`, undefined, representation)
      ).json()
    ).events as { type: string; actorUserId: string; value?: string | null }[];
  expect(
    (await audit("3"))
      .filter((event) => event.type === "project.harness_set")
      .map((event) => [event.actorUserId, event.value])
      .reverse(),
    "D34-SETTINGS-01 one audit row per change, with what it set",
  ).toEqual([
    [fixture.identities.a.id, "pi; pi"],
    [fixture.identities.a.id, "auto; none"],
  ]);
  // An older client keeps the event types it knows.
  expect((await audit("")).some((event) => event.type === "project.harness_set")).toBe(false);
}, 60000);

it("D34-SAVE-01 a plan task names only a harness the project allows and a profile qualifies", async () => {
  await start();
  const p = await freshProject();
  const open = await submitted(p);
  const disablePi = await qualify("pi");
  const notAllowed = {
    status: 422,
    error: { code: "PROFILE_UNAVAILABLE", message: E3ErrorDetails.HARNESS_NOT_ALLOWED.message },
  };
  // Qualified, but this project allows no harness per task yet.
  expect(await refusal(planned(open, [task("page", "pi")]))).toEqual(notAllowed);
  expect((await setHarness(p, null, ["pi"])).status).toBe(200);
  // OpenCode is not allowed here.
  expect(await refusal(planned(open, [task("page", "opencode")]))).toEqual(notAllowed);
  const saved = await planned(open, [task("page", "pi")]);
  expect(saved.status).toBe(200);
  expect(open.r.plan?.payload.tasks[0]).toMatchObject({ key: "page", harness: "pi" });
  // A representation 2 client's strict schema predates the field: it reads the plan without it.
  const older = await (await call(open.a, "GET", open.R, undefined, "")).json();
  expect(Object.keys(older.request.plan.payload.tasks[0])).not.toContain("harness");
  const revision = await (await call(open.a, "GET", `${open.R}/plans/1`, undefined, "")).json();
  expect(Object.keys(revision.plan.payload.tasks[0])).not.toContain("harness");
  const current = await (await call(open.a, "GET", `${open.R}/plans/1`)).json();
  expect(current.plan.payload.tasks[0].harness).toBe("pi");
  // Withdrawn after it was allowed: the next save naming it is refused, and writes nothing.
  await disablePi();
  expect(await refusal(planned(open, [task("page-2", "pi")]))).toEqual(notAllowed);
  expect((await revisionHarnesses(open.r.id)).length).toBe(1);
  // A task that names no harness is saved as before.
  expect((await planned(open, [task("page-3")])).status).toBe(200);
}, 60000);

it("D34-REPR-01 an older client cannot save over a plan whose tasks name a harness", async () => {
  await start();
  const p = await freshProject();
  const open = await submitted(p);
  await qualify("pi");
  expect((await setHarness(p, null, ["pi"])).status).toBe(200);
  expect((await planned(open, [task("on-pi", "pi"), task("other")])).status).toBe(200);
  // A representation 2 client reads the plan without the task's harness...
  const older = async () =>
    (await (await call(open.a, "GET", open.R, undefined, "")).json()).request;
  const read = (await older()).plan.payload;
  expect(read.tasks.map((item: object) => "harness" in item)).toEqual([false, false]);
  const resave = async (payload: unknown) =>
    call(
      open.a,
      "PUT",
      `${open.R}/plan`,
      { requestKey: randomUUID(), expectedVersion: (await older()).version, plan: payload },
      "",
    );
  // ...so saving what it read would quietly move the Pi task to the revision's default (ADR-016):
  // refused, with a code and a text its strict schema knows, and nothing written.
  expect(await refusal(resave({ ...read, tasks: [...read.tasks, task("added")] }))).toEqual({
    status: 409,
    error: { code: "REVISION_CONFLICT", message: E3ErrorMessages.REVISION_CONFLICT },
  });
  expect(await revisionHarnesses(open.r.id)).toHaveLength(1);
  // Once no task of the current revision names a harness, it saves as before.
  expect((await planned(open, [task("on-pi"), task("other")])).status).toBe(200);
  const plain = (await older()).plan.payload;
  expect((await resave({ ...plain, tasks: [...plain.tasks, task("added")] })).status).toBe(200);
  expect(await revisionHarnesses(open.r.id)).toHaveLength(3);
}, 60000);

it("D34-DEFAULT-01 a revision keeps the default in force when written; Pi becomes it once qualified", async () => {
  await start();
  const p = await freshProject();
  const open = await submitted(p);
  const page = [task("page")];
  // No Pi profile qualified and nothing set: the revision names no harness.
  expect((await planned(open, page)).status).toBe(200);
  expect(await revisionHarnesses(open.r.id)).toEqual([[1, null]]);
  // D56 answer 3: once Pi is qualified it becomes the default of new revisions by itself; the
  // revision already written keeps its own (ADR-016).
  await qualify("pi");
  expect(await revisionHarnesses(open.r.id)).toEqual([[1, null]]);
  // The same plan saved again is a new revision, since its default changed; once more, it is not
  // (UI-FLOW U1).
  expect((await planned(open, page)).status).toBe(200);
  expect((await planned(open, page)).status).toBe(200);
  expect(await revisionHarnesses(open.r.id)).toEqual([
    [1, null],
    [2, "pi"],
  ]);
  // A manager picks OpenCode: the revisions already written keep theirs, the next one takes it.
  await qualify("opencode");
  expect((await setHarness(p, "opencode", [])).status).toBe(200);
  expect(await revisionHarnesses(open.r.id)).toEqual([
    [1, null],
    [2, "pi"],
  ]);
  expect((await planned(open, page)).status).toBe(200);
  expect(await revisionHarnesses(open.r.id)).toEqual([
    [1, null],
    [2, "pi"],
    [3, "opencode"],
  ]);
}, 60000);

it("D34-ADMIT-01 a task whose planned profile is withdrawn is refused, never run on another", async () => {
  expect(await freeSlots(), "an earlier suite holds every execution slot").toBeGreaterThan(0);
  await start();
  const p = await freshProject();
  const disablePi = await qualify("pi");
  await qualify("opencode");
  expect((await setHarness(p, null, ["pi", "opencode"])).status).toBe(200);
  const open = await submitted(p);
  // No budget: the plan is not delegated, so only a person admits it. Written while Pi is
  // qualified, the revision's default is Pi.
  const tasks = [task("on-pi", "pi"), task("by-default"), task("on-opencode", "opencode")];
  expect((await planned(open, tasks)).status).toBe(200);
  expect(await revisionHarnesses(open.r.id)).toEqual([[1, "pi"]]);
  await approved(open);
  await disablePi();
  // The task's own Pi, and the revision's Pi for the task naming none: refused, though OpenCode
  // is qualified and allowed here. Nothing is held for either.
  for (const key of ["on-pi", "by-default"]) {
    expect(await refusal(admit(open, key)), key).toEqual({
      status: 422,
      error: { code: "PROFILE_UNAVAILABLE", message: E3ErrorMessages.PROFILE_UNAVAILABLE },
    });
    expect(await refusal(admit(open, key, "")), `${key} for representation 2`).toEqual({
      status: 422,
      error: { code: "RISK_BLOCKED", message: E3ErrorMessages.RISK_BLOCKED },
    });
  }
  expect(await runsOf(open.r.id)).toEqual([]);
  // The task planned on OpenCode runs: the refusal was its harness's, not the plan's.
  expect((await admit(open, "on-opencode")).status).toBe(202);
  await expect
    .poll(() => runsOf(open.r.id), { timeout: 20000 })
    .toEqual([["on-opencode", "simulated"]]);
}, 60000);

it("D34-SCHEDULE-01 the scheduler admits no task whose profile is unavailable and stops fetching its plan", async () => {
  expect(await freeSlots(), "an earlier suite holds every execution slot").toBeGreaterThan(0);
  await start();
  const p = await freshProject();
  const disablePi = await qualify("pi");
  await qualify("opencode");
  // Tasks that name no harness run on OpenCode here; a task may name Pi.
  expect((await setHarness(p, "opencode", ["pi"])).status).toBe(200);
  // Held while the plan is written and approved, so the scheduler sees it complete.
  await setExecutionDrain(pool, true);
  const open = await submitted(p);
  expect(
    (await planned(open, [task("on-pi", "pi", 1), task("by-default", undefined, 1)], 10)).status,
  ).toBe(200);
  await approved(open);
  // With no scheduler running, its candidate list holds the plan: delegated, approved, both
  // tasks runnable.
  await stop();
  await setExecutionDrain(pool, false);
  expect(await candidates(), "D34-SCHEDULE-01 the plan is not schedulable at all").toContain(
    open.r.id,
  );
  await disablePi();
  // The scheduler admits the task it can run, and never the Pi one, on Pi or on another harness.
  await start();
  await expect
    .poll(() => runsOf(open.r.id), { timeout: 20000 })
    .toEqual([["by-default", "simulated"]]);
  await new Promise((resolve) => setTimeout(resolve, 5000));
  expect(await runsOf(open.r.id), "D34-SCHEDULE-01 the Pi task was admitted").toEqual([
    ["by-default", "simulated"],
  ]);
  // Only the Pi task is left: the plan is no longer a candidate, so the scheduler neither
  // fetches nor retries it until a person qualifies a profile or changes the plan.
  await stop();
  expect(await candidates(), "D34-SCHEDULE-01 the scheduler still fetches the plan").not.toContain(
    open.r.id,
  );
  await start();
  // A person is refused the same way.
  expect(await refusal(admit(open, "on-pi"))).toMatchObject({
    status: 422,
    error: { code: "PROFILE_UNAVAILABLE" },
  });
}, 120000);
