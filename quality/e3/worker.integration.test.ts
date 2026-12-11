import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { lstat, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { E3ErrorDetails, E3ErrorMessages, type E3PlanPayload } from "@crewmunk/contracts";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import { SnapshotStore } from "../../apps/api/dist/workflow/storage.js";
import {
  RECIPE_EXECUTOR_PROTOCOL,
  type RecipeExecutor,
  WorkflowWorker,
} from "../../apps/api/dist/workflow/worker.js";
import { WorkshopError } from "../../apps/api/dist/workshop/errors.js";
import type { WorkshopSimulator } from "../../apps/api/dist/workshop/index.js";
import type { PoolClient } from "../../packages/db/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { asRuleManager } from "../e6/rule-manager.mjs";
import { readE3Context } from "./context.mjs";
const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool } = createDatabase(context.databaseUrl);
let app: ReturnType<typeof buildApp> | undefined;
let origin: string;
const notices = new Map<string, string>();
const subscribers = new Set<(id: string) => void>();
let observer: PoolClient;
beforeAll(async () => {
  observer = await pool.connect();
  await observer.query(
    `CREATE FUNCTION e3_qa_worker_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_notify('e3_qa_worker',json_build_object('id',NEW.id,'state',NEW.state)::text); RETURN NEW; END $$; CREATE TRIGGER e3_qa_worker_notice AFTER INSERT OR UPDATE OF state ON workflow_runs FOR EACH ROW EXECUTE FUNCTION e3_qa_worker_notice(); LISTEN e3_qa_worker`,
  );
  observer.on("notification", (m) => {
    if (m.payload) {
      const n = JSON.parse(m.payload);
      notices.set(n.id, n.state);
      for (const f of subscribers) f(n.id);
    }
  });
});
async function stop() {
  await app?.close();
  app = undefined;
}
afterEach(stop);
afterAll(async () => {
  await observer.query(
    "UNLISTEN *; DROP TRIGGER e3_qa_worker_notice ON workflow_runs; DROP FUNCTION e3_qa_worker_notice()",
  );
  observer.release();
  await pool.end();
});
async function start(executor?: RecipeExecutor, limit?: number, simulator?: WorkshopSimulator) {
  app = buildApp(
    context,
    { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true, simulator },
    { ...context, simulationOnly: true, executor },
    undefined,
    limit,
  );
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
}
function held() {
  let begin: (() => void) | undefined;
  let release: ((v: { text: string }) => void) | undefined;
  const started = new Promise<void>((r) => {
    begin = r;
  });
  const result = new Promise<{ text: string }>((r) => {
    release = r;
  });
  return {
    started,
    release: () => release?.({ text: "Résultat synthétique public" }),
    executor: {
      protocol: RECIPE_EXECUTOR_PROTOCOL,
      async run() {
        begin?.();
        return result;
      },
    },
  };
}
async function call(
  cookie: string,
  method: string,
  url: string,
  body?: unknown,
  signal?: AbortSignal,
  extra: Record<string, string> = {},
) {
  return fetch(origin + url, {
    method,
    signal,
    headers: {
      ...extra,
      cookie,
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function login(who = "a") {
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
async function prepared(
  plan?: (requestId: string) => E3PlanPayload,
  projectId: string = fixture.projects.a,
  headers: Record<string, string> = {},
) {
  const a = await login();
  const b = await login("b");
  const P = `/api/e3/projects/${projectId}`;
  const pre = await call(a, "POST", `${P}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      title: "Contrôle worker",
      objective: "Exécution simulée détenue",
      result: "Reçu",
      criteria: ["Sans effet externe"],
      impacts: "",
      target: { kind: "unqualified" },
    },
  });
  expect(pre.status).toBe(201);
  const { preview } = await pre.json();
  await call(a, "POST", `${P}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  let response = await call(a, "POST", `${P}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  expect(response.status).toBe(201);
  let { request: r } = await response.json();
  const R = `${P}/requests/${r.id}`;
  for (const [suffix, body] of [
    ["triage", { channel: "application", risk: "low", priority: 1 }],
    [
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
    [
      "plan",
      {
        plan: plan?.(r.id) ?? {
          format: "e3-plan-v1",
          tasks: [
            {
              key: "local",
              title: "Recette",
              deliverable: "Reçu local",
              criteria: ["Simulé"],
              dependencies: [],
            },
          ],
        },
      },
    ],
  ] as const) {
    // D16: c, a manager who does not write the plan, sets its rule.
    const send = async () =>
      call(
        suffix === "decision-rule" ? await login("c") : a,
        "PUT",
        `${R}/${suffix}`,
        { requestKey: randomUUID(), expectedVersion: r.version, ...body },
        undefined,
        headers,
      );
    response =
      suffix === "decision-rule"
        ? await asRuleManager(pool, projectId, fixture.identities.c.id, send)
        : await send();
    expect(response.status).toBe(200);
    r = (await response.json()).request;
  }
  response = await call(
    b,
    "POST",
    `${R}/decisions`,
    {
      requestKey: randomUUID(),
      expectedVersion: r.version,
      basisHash: r.approvalBasisHash,
      choice: "approve",
      comment: "",
    },
    undefined,
    headers,
  );
  expect(response.status).toBe(201);
  r = (await response.json()).request;
  return {
    a,
    b,
    R,
    r,
    admitBody: {
      requestKey: randomUUID(),
      expectedVersion: r.version,
      basisHash: r.approvalBasisHash,
      planRevision: r.plan.revision,
    },
  };
}
function task(key: string, maxCostEur: number | null): E3PlanPayload["tasks"][number] {
  return { key, title: key, deliverable: key, criteria: [key], dependencies: [], maxCostEur };
}

it("IRIS-ADMISSION-01 reprend le mandat après redémarrage, saute un échec et respecte le solde", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async ({ task }) => {
    if (task.key === "incertain") throw new Error("Coût inconnu après l’entrée de l’exécuteur.");
    return { text: task.deliverable, costCents: task.key === "source" ? 1200 : 0 };
  });
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  await setExecutionDrain(pool, true);
  try {
    const x = await prepared((id) => ({
      format: "e3-plan-v1",
      budgetEur: 20,
      tasks: [
        task("source", 12.25),
        task("incertain", 6),
        task("trop-cher", 3),
        task("a-chiffrer", null),
        {
          ...task("suite", 2),
          dependencies: [
            {
              requestId: id,
              planRevision: 1,
              taskKey: "source",
              milestone: "simulation_completed",
            },
          ],
        },
      ],
    }));
    const states = async () =>
      (
        await pool.query(
          `SELECT task_key,state,budget_reserved_cents,budget_spent_cents,actor_id,receipt FROM workflow_runs
       WHERE request_id=$1 ORDER BY queued_at,id`,
          [x.r.id],
        )
      ).rows;
    expect(await states()).toHaveLength(0);
    await stop();
    await setExecutionDrain(pool, false);
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
    await expect
      .poll(async () => (await states()).map((r) => [r.task_key, r.state]), { timeout: 25000 })
      .toEqual([
        ["source", "simulated"],
        ["incertain", "failed"],
        ["suite", "simulated"],
      ]);
    const runs = await states();
    expect(runs.map((r) => [r.budget_reserved_cents, r.budget_spent_cents])).toEqual([
      [1225, 1200],
      [600, null],
      [200, 0],
    ]);
    expect(runs.every((r) => r.actor_id === fixture.identities.a.id)).toBe(true);
    expect(runs[0].receipt.modelCostEur).toBeNull();
    expect(run.mock.calls.map(([input]) => input.task.key)).toEqual([
      "source",
      "incertain",
      "suite",
    ]);
    const view = (await (await call(x.a, "GET", x.R)).json()).request;
    expect(view.budget).toEqual({ limitEur: 20, spentEur: 12, reservedEur: 6, availableEur: 2 });
    for (const [key, reason] of [
      ["trop-cher", "BUDGET_EXHAUSTED"],
      ["a-chiffrer", "COST_UNKNOWN"],
    ]) {
      const blocked = await call(x.a, "POST", `${x.R}/tasks/${key}/runs`, {
        ...x.admitBody,
        requestKey: randomUUID(),
        expectedVersion: view.version,
      });
      expect(blocked.status).toBe(409);
      expect((await blocked.json()).error.code).toBe(reason);
    }
  } finally {
    await setExecutionDrain(pool, false);
  }
}, 35000);

it("IRIS-ADMISSION-02 exige la session et la capacité du délégant dès la révision du plan", async () => {
  const budgeted = (): E3PlanPayload => ({
    format: "e3-plan-v1",
    budgetEur: 0,
    tasks: [task("local", 0)],
  });
  await start();
  await setExecutionDrain(pool, true);
  try {
    const scope = [fixture.projects.a, fixture.identities.a.id];
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
      scope,
    );
    let unmandated: Awaited<ReturnType<typeof prepared>>;
    try {
      unmandated = await prepared(budgeted);
    } finally {
      await pool.query(
        "INSERT INTO project_capabilities VALUES($1,$2,'project.admit_recipe')",
        scope,
      );
    }
    // CI-04 re-review: restoring the author's project.admit_recipe, a right the plan's approval
    // does not rest on, keeps the basis and b's vote; only the delegation stays unmandated.
    const renew = (await (await call(unmandated.b, "GET", unmandated.R)).json()).request;
    expect(renew.approvalBasisHash).toBe(unmandated.r.approvalBasisHash);
    expect(
      renew.decisions.map(({ invalidated }: { invalidated: boolean }) => invalidated),
      "MATERIAL-08 restoring the author's admission right voided the approval",
    ).toEqual([false]);
    const invalidSession = await prepared(budgeted);
    expect((await call(invalidSession.a, "POST", "/api/e1/logout", {})).status).toBe(200);
    const legacy = await prepared();
    const valid = await prepared(budgeted);
    const requests = [unmandated, invalidSession, legacy, valid];
    for (const req of requests) {
      const view = (await (await call(valid.a, "GET", req.R)).json()).request;
      expect(view.taskEligibility[0].canAdmit).toBe(true);
    }
    await setExecutionDrain(pool, false);
    const runs = () =>
      pool.query("SELECT request_id,state FROM workflow_runs WHERE request_id=ANY($1::uuid[])", [
        requests.map((req) => req.r.id),
      ]);
    await expect
      .poll(async () => (await runs()).rows, { timeout: 10000 })
      .toEqual([{ request_id: valid.r.id, state: "simulated" }]);
  } finally {
    await setExecutionDrain(pool, false);
  }
});
it("D16-UPGRADE-01 an approval recorded under its plan author's rule before D16 decides nothing", async () => {
  await start();
  // A manual request whose run is queued, and a delegated one Iris would admit on its own.
  const manual = await prepared();
  const runId = await admitDelayed(manual);
  await setExecutionDrain(pool, true);
  try {
    const delegated = await prepared(() => ({
      format: "e3-plan-v1",
      budgetEur: 0,
      tasks: [task("local", 0)],
    }));
    const requests = [manual.r.id, delegated.r.id];
    // shortcut: the pre-D16 state is seeded with triggers off: each recorded rule's author
    // becomes the plan author, as when the author set the rule before writing the plan.
    const seed = await pool.connect();
    try {
      await seed.query("BEGIN");
      await seed.query("SET LOCAL session_replication_role=replica");
      const rewritten = await seed.query(
        `UPDATE workflow_decision_rules dr SET actor_id=p.author_id
         FROM workflow_requests r JOIN workflow_plans p ON p.request_id=r.id AND p.revision=r.plan_revision
         WHERE dr.request_id=r.id AND dr.revision=r.rule_revision AND r.id=ANY($1::uuid[])`,
        [requests],
      );
      expect(rewritten.rowCount).toBe(2);
      await seed.query("COMMIT");
    } catch (error) {
      await seed.query("ROLLBACK");
      throw error;
    } finally {
      seed.release();
    }
    for (const request of [manual, delegated]) {
      const view = (
        await (
          await fetch(`${origin}${request.R}`, {
            headers: { cookie: request.a, "x-crewmunk-project-representation": "3" },
          })
        ).json()
      ).request;
      expect(
        [
          view.decision,
          view.approvalBasisHash,
          view.decisions.map((d: { invalidated: boolean }) => d.invalidated),
        ],
        "D16-UPGRADE-01 an approval under the author's rule still decided the plan",
      ).toEqual([
        {
          status: "none",
          // a, the plan author, is the only manager left: another member needs the right.
          waitingOn: "other_manager_grant",
          resolutionOwnerId: fixture.identities.accessOnly.id,
          ruleSetByAuthor: true,
        },
        null,
        [true],
      ]);
    }
    await setExecutionDrain(pool, false);
    // Two scheduler sweeps run every 2 s; neither may admit the delegated plan.
    await new Promise((resolve) => setTimeout(resolve, 5000));
    expect(
      (
        await pool.query("SELECT count(*)::int AS n FROM workflow_runs WHERE request_id=$1", [
          delegated.r.id,
        ])
      ).rows[0].n,
      "D16-UPGRADE-01 Iris admitted a plan its author's rule approved",
    ).toBe(0);
    await makeEligible(runId);
    await observed(runId, ["simulated", "failed", "uncertain"]);
    expect(
      (
        await pool.query(
          "SELECT state,reason,receipt,local_executor_called AS executor FROM workflow_runs WHERE id=$1",
          [runId],
        )
      ).rows[0],
      "D16-UPGRADE-01 a run queued under the author's rule passed its claim",
    ).toMatchObject({ state: "failed", reason: "CONTEXT_CHANGED", receipt: null });
  } finally {
    await setExecutionDrain(pool, false);
  }
});
it("IRIS-ADMISSION-03 conserve le plafond d’un run repris après une prise au coût incertain", async () => {
  await start();
  const scope = [fixture.projects.a, fixture.identities.a.id];
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    scope,
  );
  try {
    const x = await prepared(() => ({
      format: "e3-plan-v1",
      budgetEur: 2,
      tasks: [task("local", 2)],
    }));
    const runId = await admitDelayed(x, x.b);
    await stop();
    // The previous worker had already taken the job before it stopped.
    await pool.query(
      `UPDATE workflow_runs SET state='running',started_at=clock_timestamp()-interval '1 minute',
      lease_owner=$2,lease_generation=1,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,
      [runId, randomUUID()],
    );
    await makeEligible(runId);
    await start();
    await observed(runId, ["uncertain"]);
    expect(
      (
        await pool.query(
          "SELECT reason,receipt,budget_spent_cents,budget_reserved_cents FROM workflow_runs WHERE id=$1",
          [runId],
        )
      ).rows[0],
    ).toEqual({
      reason: "RECOVERY_REQUIRED",
      receipt: null,
      budget_spent_cents: null,
      budget_reserved_cents: 200,
    });
  } finally {
    await pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.admit_recipe')",
      scope,
    );
  }
});
// The second leg is the original finding: an invalid executor cost next to effect intents.
it.each([
  {
    name: "L5-D2-CLOSING keeps the executor cost",
    costCents: 150,
    intent: false,
    expected: { budget_spent_cents: 150, budget_review_required: false },
  },
  {
    name: "L5-D2-INTENTS flags an invalid executor cost next to effect intents for review",
    costCents: 3e9,
    intent: true,
    expected: { budget_spent_cents: null, budget_review_required: true },
  },
])(
  "$name when the worker closes between the stop and the promote",
  async ({ costCents, intent, expected }) => {
    await start();
    const x = await prepared(() => ({
      format: "e3-plan-v1",
      budgetEur: 2,
      tasks: [task("local", 2)],
    }));
    const runId = await admitDelayed(x);
    await stop();
    // An effect intent needs a run under a shared budget binding, which this suite's earlier
    // unbound runs refuse at admission (COST_UNKNOWN).
    // shortcut: the binding is attributed with triggers off and removed after the test;
    // HOSTILE-07 covers a binding admitted through the product on a live claim.
    const binding = randomUUID();
    const caps = [randomUUID(), randomUUID(), randomUUID()];
    const unchecked = async (...statements: [string, unknown[]][]) => {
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
    };
    if (intent) {
      const [orgCap, projectCap, accountCap] = caps;
      await unchecked(
        [
          `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
           VALUES ($1,'organization',$2,10000000),($3,'project',$4,10000000),
                  ($5,'account',gen_random_uuid(),10000000)`,
          [orgCap, fixture.organizationId, projectCap, fixture.projects.a, accountCap],
        ],
        [
          `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,
             account_cap_id) VALUES ($1,$2,$3,$4,$5)`,
          [binding, fixture.projects.a, orgCap, projectCap, accountCap],
        ],
        ["UPDATE workflow_runs SET budget_binding_id=$2 WHERE id=$1", [runId, binding]],
      );
    }
    const servicesA = createApplicationServices(context);
    const workerA = new WorkflowWorker(servicesA, new SnapshotStore(context.artifactRoot), {
      protocol: RECIPE_EXECUTOR_PROTOCOL,
      run: async (input) => {
        if (intent)
          await pool.query(
            `INSERT INTO workflow_effect_intents(id,run_id,effect_key,kind,target_hash,scope_hash,
               input_hash,max_cents,lease_generation)
             SELECT gen_random_uuid(),id,'l5-d2-effect','append_fixture_marker',$2,$2,$2,100,
               lease_generation FROM workflow_runs WHERE id=$1`,
            [input.runId, "e".repeat(64)],
          );
        return { text: "Résultat synthétique public", costCents };
      },
    });
    // Close the worker once the stop witness is about to be written, so the promote finds it closing.
    const connect = servicesA.pool.connect.bind(servicesA.pool);
    let closing: Promise<void> | undefined;
    const watch = <T extends { query: unknown }>(client: T) => {
      const query = client.query as (...args: unknown[]) => unknown;
      client.query = ((...args: unknown[]) => {
        if (!closing && String(args[0]).startsWith("UPDATE workflow_runs SET local_stopped_at"))
          closing = workerA.close();
        return Reflect.apply(query, client, args);
      }) as T["query"];
      return client;
    };
    // Pool.query uses the callback form; only the worker's own transactions await a client.
    vi.spyOn(servicesA.pool, "connect").mockImplementation(((...args: unknown[]) => {
      if (typeof args[0] === "function") return Reflect.apply(connect, servicesA.pool, args);
      return connect().then(watch);
    }) as unknown as typeof servicesA.pool.connect);
    try {
      await workerA.start();
      await makeEligible(runId);
      await expect
        .poll(
          async () =>
            (await pool.query("SELECT state FROM workflow_runs WHERE id=$1", [runId])).rows[0]
              .state,
          { timeout: 10000 },
        )
        .toBe("uncertain");
      expect(closing).toBeDefined();
      expect(
        (
          await pool.query(
            `SELECT reason,budget_reserved_cents,budget_spent_cents,budget_review_required
           FROM workflow_runs WHERE id=$1`,
            [runId],
          )
        ).rows[0],
        "L5-D2 a closing worker dropped the executor's reported cost",
      ).toEqual({ reason: "RECOVERY_REQUIRED", budget_reserved_cents: 200, ...expected });
    } finally {
      await (closing ?? workerA.close());
      vi.restoreAllMocks();
      await servicesA.pool.end();
      // The flagged run and the slot it keeps would refuse every later admission of the suite.
      if (intent)
        await unchecked(
          [
            "UPDATE workflow_runs SET budget_review_required=false,budget_binding_id=NULL WHERE id=$1",
            [runId],
          ],
          ["DELETE FROM workflow_reservations WHERE run_id=$1", [runId]],
          // Even a revoked binding or a disabled cap marks the project as budget-configured.
          ["DELETE FROM workflow_budget_bindings WHERE id=$1", [binding]],
          ["DELETE FROM workflow_budget_caps WHERE id=ANY($1::uuid[])", [caps]],
        );
    }
  },
  30000,
);
// COLLAB10: pg-boss delivers the job again after its last claim lapsed, so the live-claim check
// passes and the worker's own guard on that run (pendingLocalStop || retryCount > 2 ||
// ambiguousCost) must end it for recovery. Each leg seeds exactly one of the three true. A run
// with a dispatch always takes the first: its stop commits with its terminal state.
it.each([
  { leg: "pendingLocalStop", claimed: true, dispatched: true, budget: false, retry: 1 },
  // The queue's own retries stop at 2; pg-boss retry() on the failed job raises its limit by one,
  // so the next fetch delivers retry 3. The seeded row is what retry() leaves.
  { leg: "retryCount", claimed: false, dispatched: false, budget: false, retry: 3 },
  { leg: "ambiguousCost", claimed: true, dispatched: false, budget: true, retry: 1 },
])(
  "COLLAB10-RECLAIM-01 $leg: a redelivered job ends the run for recovery without a re-claim",
  async ({ leg, claimed, dispatched, budget, retry }) => {
    const run = vi.fn<RecipeExecutor["run"]>(async () => ({ text: "Résultat synthétique public" }));
    // Started first: startup recovery would settle the seeded run before any delivery.
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
    const x = await prepared(
      budget
        ? () => ({ format: "e3-plan-v1", budgetEur: 2, tasks: [task("local", 2)] })
        : undefined,
    );
    const runId = await admitDelayed(x);
    if (claimed)
      await pool.query(
        `UPDATE workflow_runs SET state='running',started_at=clock_timestamp()-interval '1 minute',
         lease_owner=$2,lease_generation=1,lease_until=clock_timestamp()-interval '1 second'
         WHERE id=$1`,
        [runId, randomUUID()],
      );
    // 0043 accepts the dispatch only as a pin of the current claim.
    if (dispatched)
      await pool.query("UPDATE workflow_runs SET local_dispatch_generation=1 WHERE id=$1", [runId]);
    const readRun = async () =>
      (
        await pool.query(
          `SELECT state,reason,receipt,started_at,lease_owner,lease_until,lease_generation,
             local_dispatch_generation,local_stopped_at,budget_reserved_cents,
             EXISTS (SELECT 1 FROM workflow_reservations WHERE run_id=$1) AS reserved
           FROM workflow_runs WHERE id=$1`,
          [runId],
        )
      ).rows[0];
    const before = await readRun();
    expect(before.budget_reserved_cents === null, `${leg}: seeded budget`).toBe(!budget);
    // Capture any re-claim or dispatch statement the redelivery sends for this run.
    const sent: string[] = [];
    const clientPrototype = Object.getPrototypeOf(observer) as Pick<PoolClient, "query">;
    const originalQuery = clientPrototype.query;
    const query = vi.spyOn(clientPrototype, "query").mockImplementation(function (
      this: PoolClient,
      ...args: unknown[]
    ) {
      if (
        typeof args[0] === "string" &&
        /^UPDATE workflow_runs SET (state='running'|local_dispatch_generation=)/.test(args[0]) &&
        Array.isArray(args[1]) &&
        args[1][0] === runId
      )
        sent.push(args[0].slice(0, 48));
      return Reflect.apply(originalQuery, this, args);
    });
    try {
      // A pg-boss redelivery: a job already started once, back in retry (fetch adds one).
      const released = await pool.query(
        `UPDATE crewmunk_e3_jobs.job SET state='retry',retry_count=$2-1,retry_limit=GREATEST(retry_limit,$2),
           started_on=clock_timestamp()-interval '1 minute',start_after=clock_timestamp()-interval '1 second'
         WHERE id=$1 AND state='created'`,
        [runId, retry],
      );
      expect(released.rowCount).toBe(1);
      const readJob = async () =>
        (
          await pool.query("SELECT state,retry_count FROM crewmunk_e3_jobs.job WHERE id=$1", [
            runId,
          ])
        ).rows[0];
      await expect
        .poll(async () => (await readJob()).state, { timeout: 10000 })
        .toMatch(/^(completed|failed)$/);
      const after = await readRun();
      expect(
        { sent, called: run.mock.calls.length, job: await readJob() },
        `COLLAB10-RECLAIM-01 ${leg}: the redelivery re-claimed or dispatched the run`,
      ).toEqual({ sent: [], called: 0, job: { state: "completed", retry_count: retry } });
      expect(after, `COLLAB10-RECLAIM-01 ${leg}: the guard did not end the run`).toEqual({
        ...before,
        state: "uncertain",
        reason: "RECOVERY_REQUIRED",
        receipt: null,
        // The terminal's own increment only: a re-claim adds one more and a new start.
        lease_generation: String(BigInt(before.lease_generation) + 1n),
        lease_owner: null,
        lease_until: null,
        // A dispatch without its stop keeps the slot until it is reconciled.
        reserved: dispatched,
      });
      expect(await terminalEvents(runId)).toBe(1);
    } finally {
      query.mockRestore();
      await stop();
      // The held slot would refuse every later admission of the suite. The seeded dispatch never
      // ran an executor, so its stop is stamped here to free the slot.
      await pool.query(
        "UPDATE workflow_runs SET local_stopped_at=clock_timestamp() WHERE id=$1 AND local_dispatch_generation IS NOT NULL AND local_stopped_at IS NULL",
        [runId],
      );
      await pool.query("DELETE FROM workflow_reservations WHERE run_id=$1", [runId]);
    }
  },
  30000,
);
function observed(id: string, states: string[]) {
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (states.includes(notices.get(id) ?? "")) {
        clearTimeout(timer);
        subscribers.delete(check);
        resolve();
      }
    };
    const timer = setTimeout(() => {
      subscribers.delete(check);
      reject(new Error("État SQL attendu non observé."));
    }, 8000);
    subscribers.add(check);
    check();
  });
}
async function admitDelayed(request: Awaited<ReturnType<typeof prepared>>, actor = request.a) {
  // The HTTP request admits the job before it becomes eligible in the test window.
  await pool.query(`
    CREATE FUNCTION e8_qa_defer_protocol_job() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.start_after := clock_timestamp() + interval '1 hour';
      RETURN NEW;
    END $$;
    CREATE TRIGGER e8_qa_defer_protocol_job BEFORE INSERT ON crewmunk_e3_jobs.job
      FOR EACH ROW EXECUTE FUNCTION e8_qa_defer_protocol_job();
  `);
  let runId: string;
  try {
    const admitted = await call(actor, "POST", `${request.R}/tasks/local/runs`, request.admitBody);
    expect(admitted.status).toBe(202);
    runId = (await admitted.json()).run.id;
  } finally {
    await pool.query(`
      DROP TRIGGER e8_qa_defer_protocol_job ON crewmunk_e3_jobs.job;
      DROP FUNCTION e8_qa_defer_protocol_job();
    `);
  }
  return runId;
}

async function makeEligible(runId: string) {
  const released = await pool.query(
    `UPDATE crewmunk_e3_jobs.job SET start_after=clock_timestamp()-interval '1 second'
     WHERE id=$1 AND state='created' AND start_after>clock_timestamp()`,
    [runId],
  );
  expect(released.rowCount).toBe(1);
}

it("E4-FILE-01 transmet le run admis au broker et relit sa session sans seconde création", async () => {
  const stateDir = await mkdtemp(path.join(await realpath(tmpdir()), "crewmunk-e4-file-"));
  const workerPath = fileURLToPath(new URL("../../apps/worker/dist/main.js", import.meta.url));
  const password = randomUUID();
  const capsuleId = randomUUID();
  const title = "Session synthétique E4-FILE-01";
  const text = "Reçu de simulation E4-FILE-01";
  const operations: string[] = [];
  let attemptId: string | undefined;
  let sessionId: string | undefined;
  let executionError: unknown;
  const server = createServer(async (request, response) => {
    operations.push(`${request.method} ${request.url}`);
    try {
      const basic = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
      expect(request.headers.authorization === basic).toBe(true);
      if (request.method === "POST" && request.url === "/api/session") {
        expect(operations).toHaveLength(1);
        request.setEncoding("utf8");
        let body = "";
        for await (const chunk of request) {
          body += chunk;
          expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1024);
        }
        const filename = `opencode-${attemptId}.json`;
        expect(await readdir(stateDir)).toEqual([filename]);
        const marker = path.join(stateDir, filename);
        expect((await stat(marker)).mode & 0o777).toBe(0o600);
        const intent = JSON.parse(await readFile(marker, "utf8"));
        expect(intent.attemptId).toBe(attemptId);
        expect(intent.sessionId).toMatch(/^ses_[a-f0-9-]{36}$/);
        expect(JSON.parse(body)).toEqual({
          id: intent.sessionId,
          title,
          location: { directory: "/state/work" },
        });
        sessionId = intent.sessionId;
        response.destroy();
        return;
      }
      if (request.method === "GET" && sessionId && request.url === `/api/session/${sessionId}`) {
        response.setHeader("content-type", "application/json");
        response.end(
          JSON.stringify({
            data: { id: sessionId, title, location: { directory: "/state/work" } },
          }),
        );
        return;
      }
    } catch (error) {
      executionError = error;
    }
    response.writeHead(422).end();
  });

  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const run = vi.fn<RecipeExecutor["run"]>(async (input, signal) => {
      attemptId = input.runId;
      if (!attemptId) throw new Error("Identifiant d’exécution absent.");
      const worker = async () => {
        const child = promisify(execFile)(process.execPath, [workerPath, "opencode-session"], {
          env: {},
          maxBuffer: 4096,
          timeout: 5000,
          signal,
        });
        child.child.stdin?.on("error", () => {});
        child.child.stdin?.end(
          JSON.stringify({
            authorization: "e4-local-session-control/v1",
            stateDir,
            attemptId,
            capsuleId,
            origin: endpoint,
            password,
            title,
          }),
        );
        const { stdout, stderr } = await child;
        expect(stderr).toBe("");
        expect(stdout.includes(password) || stdout.includes(title)).toBe(false);
        return JSON.parse(stdout);
      };
      const scope = { kind: "opencode-session-control", attemptId, capsuleId };
      try {
        expect(await worker()).toEqual({
          ...scope,
          observation: { operation: "create", outcome: "unknown", reason: "transport" },
        });
        expect(sessionId).toBeDefined();
        expect(await worker()).toEqual({
          ...scope,
          observation: {
            operation: "read",
            outcome: "present",
            session: { id: sessionId, directory: "/state/work" },
          },
        });
        return { text };
      } catch (error) {
        executionError ??= error;
        throw error;
      }
    });
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
    const x = await prepared();
    expect(run).not.toHaveBeenCalled();
    expect(operations).toEqual([]);
    const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
    expect(admitted.status).toBe(202);
    const runId = (await admitted.json()).run.id;
    await observed(runId, ["simulated", "failed", "uncertain"]);
    expect(attemptId, "Le runId admis doit parvenir à l’exécuteur.").toBe(runId);
    expect(executionError).toBeUndefined();
    expect(run).toHaveBeenCalledTimes(1);
    expect(operations).toEqual(["POST /api/session", `GET /api/session/${sessionId}`]);
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              "SELECT state, retry_count, data FROM crewmunk_e3_jobs.job WHERE id=$1",
              [runId],
            )
          ).rows[0],
        { timeout: 8000, interval: 100 },
      )
      .toEqual({
        state: "completed",
        retry_count: 0,
        data: { runId },
      });
    const result = await call(x.a, "GET", `${x.R}/runs/${runId}`);
    expect(result.status).toBe(200);
    expect((await result.json()).run).toMatchObject({
      id: runId,
      state: "simulated",
      receipt: {
        kind: "simulated",
        artifactHash: createHash("sha256").update(JSON.stringify({ text })).digest("hex"),
        externalCalls: 0,
        modelTokens: null,
        modelLatencyMs: null,
        modelCostEur: null,
      },
    });
  } finally {
    try {
      await stop();
    } finally {
      try {
        if (server.listening) {
          const closed = once(server, "close");
          server.close();
          server.closeAllConnections();
          await closed;
        }
      } finally {
        await rm(stateDir, { recursive: true, force: true });
      }
    }
  }
});

const nativeQueuePort = process.env.CREWMUNK_E4_QUEUE_RECIPE_PORT;
const nativeQueuePassword = process.env.CREWMUNK_E4_QUEUE_RECIPE_PASSWORD;
const nativeQueuePhase = process.env.CREWMUNK_E4_QUEUE_ISOLATION_PHASE;
type NativeQueueAttempt = {
  runId: string;
  stateDir: string;
  sessionId: string;
  promptId: string;
  capsuleId: string;
};
type NativeQueueHandoff = NativeQueueAttempt & { requestPath: string; receiptHash: string };
it.skipIf(nativeQueuePort === undefined && nativeQueuePassword === undefined)(
  "E4-FILE-NATIF-01 conserve l’identité du run PG18 jusqu’au prompt OpenCode et à la reprise",
  async () => {
    expect(typeof nativeQueuePort === "string" && /^[1-9][0-9]{0,4}$/.test(nativeQueuePort)).toBe(
      true,
    );
    expect(Number(nativeQueuePort)).toBeLessThanOrEqual(65535);
    expect(
      typeof nativeQueuePassword === "string" && /^[a-f0-9]{48}$/.test(nativeQueuePassword),
    ).toBe(true);
    expect([undefined, "first", "second"]).toContain(nativeQueuePhase);
    const handoff = path.join(context.stateRoot, "native-queue-first.json");
    const recordSecondHandoff =
      nativeQueuePhase === "second" && process.env.CREWMUNK_E4_QUEUE_METERED_PAIR === "1";
    let previous: NativeQueueHandoff | undefined;
    if (nativeQueuePhase === "second") {
      const meta = await lstat(handoff);
      expect(meta.isFile() && meta.uid === process.getuid?.() && meta.nlink === 1).toBe(true);
      expect(meta.mode & 0o777).toBe(0o600);
      expect(meta.size).toBeLessThanOrEqual(4096);
      previous = JSON.parse(await readFile(handoff, "utf8"));
    }
    const stateDir = await mkdtemp(
      path.join(
        nativeQueuePhase ? context.stateRoot : await realpath(tmpdir()),
        "crewmunk-e4-file-native-",
      ),
    );
    const workerPath = fileURLToPath(new URL("../../apps/worker/dist/main.js", import.meta.url));
    const capsuleId = randomUUID();
    const title = "Crewmunk transport witness";
    const policy = "witness-edit-v1";
    const text = nativeQueuePhase
      ? `Résultat de simulation E4-FILE-NATIF-01 (${nativeQueuePhase})`
      : "Résultat de simulation E4-FILE-NATIF-01";
    let attempt: NativeQueueAttempt | undefined;
    const run = vi.fn<RecipeExecutor["run"]>(async ({ runId }, signal) => {
      const {
        rows: [claim],
      } = await pool.query(
        `SELECT r.state, r.lease_owner IS NOT NULL AS leased, j.state AS job_state, j.data
           FROM workflow_runs r JOIN crewmunk_e3_jobs.job j ON j.id=r.id WHERE r.id=$1`,
        [runId],
      );
      expect(claim).toEqual({
        state: "running",
        leased: true,
        job_state: "active",
        data: { runId },
      });

      const capsule = {
        stateDir,
        attemptId: runId,
        capsuleId,
        origin: `http://127.0.0.1:${nativeQueuePort}`,
        password: nativeQueuePassword,
        title,
        policy,
      };
      const invoke = async (command: string, payload: object) => {
        const child = promisify(execFile)(process.execPath, [workerPath, command], {
          env: {},
          maxBuffer: 4096,
          timeout: 16000,
          signal,
        });
        child.child.stdin?.on("error", () => {});
        child.child.stdin?.end(JSON.stringify(payload));
        const { stdout, stderr } = await child;
        expect(stderr).toBe("");
        expect(Boolean(nativeQueuePassword && stdout.includes(nativeQueuePassword))).toBe(false);
        expect(stdout.includes(title) || stdout.includes("CREWMUNK_WIRE_PUBLIC_INPUT")).toBe(false);
        return JSON.parse(stdout);
      };
      const created = await invoke("opencode-session", {
        ...capsule,
        authorization: "e4-local-scoped-session-control/v1",
      });
      const sessionFile = path.join(stateDir, `opencode-${runId}.json`);
      const sessionBytes = await readFile(sessionFile);
      const sessionMarker = JSON.parse(sessionBytes.toString("utf8"));
      const { sessionId, parametersSha256 } = sessionMarker;
      expect((await stat(sessionFile)).mode & 0o777).toBe(0o600);
      expect(sessionMarker).toMatchObject({
        format: "crewmunk-opencode-intention/v2",
        attemptId: runId,
      });
      expect(created).toEqual({
        kind: "opencode-session-control",
        attemptId: runId,
        capsuleId,
        observation: {
          operation: "create",
          outcome: "present",
          policy,
          session: { id: sessionId, directory: "/state/work" },
        },
      });
      const promptId = `msg_${createHash("sha256")
        .update(JSON.stringify(["crewmunk-opencode-prompt-id/v1", sessionId]))
        .digest("hex")
        .slice(0, 24)}`;
      const bound = {
        ...capsule,
        authorization: "e4-local-synthetic-prompt/v1",
        sessionId,
        promptId,
      };
      // The bridge accepts no extra frame, so this must fail before HTTP.
      await expect(
        invoke("opencode-dispatch-recipe", { ...bound, capsuleId: randomUUID() }),
      ).rejects.toMatchObject({ code: 1 });
      if (previous) {
        expect(previous.runId).not.toBe(runId);
        expect(previous.stateDir).not.toBe(stateDir);
        expect(path.dirname(previous.stateDir)).toBe(context.stateRoot);
        expect(previous.sessionId).not.toBe(sessionId);
        expect(previous.capsuleId).not.toBe(capsuleId);
        // The second capsule has valid credentials for its own guest.
        await expect(
          invoke("opencode-observe", {
            ...capsule,
            attemptId: previous.runId,
            stateDir: previous.stateDir,
            authorization: "e4-local-scoped-execution-observation/v1",
            sessionId: previous.sessionId,
            promptId: previous.promptId,
          }),
        ).rejects.toMatchObject({ code: 1 });
      }
      const identity = { policy, sessionId, promptId };
      const expected = { kind: "opencode-prompt-dispatch-recipe", attemptId: runId, capsuleId };
      const emit = () => invoke("opencode-dispatch-recipe", bound);
      expect(await emit()).toEqual({
        ...expected,
        observation: {
          operation: "dispatch",
          ...identity,
          outcome: "unknown",
          reason: "transport",
        },
      });
      const promptFile = path.join(stateDir, `opencode-prompt-${runId}.json`);
      const promptBytes = await readFile(promptFile);
      expect((await stat(promptFile)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(promptBytes.toString("utf8"))).toMatchObject({
        format: "crewmunk-opencode-dispatch-recipe/v1",
        attemptId: runId,
        sessionId,
        promptId,
        sessionParametersSha256: parametersSha256,
      });
      expect(await emit()).toEqual({
        ...expected,
        observation: {
          operation: "observe",
          ...identity,
          outcome: "terminal",
          terminal: "succeeded",
        },
      });
      expect(await readFile(sessionFile)).toEqual(sessionBytes);
      expect(await readFile(promptFile)).toEqual(promptBytes);
      attempt = { runId, stateDir, sessionId, promptId, capsuleId };
      return { text };
    });
    try {
      await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
      const x = await prepared();
      expect(run).not.toHaveBeenCalled();
      const admit = () => call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
      const first = await admit();
      expect(first.status).toBe(202);
      const runId = (await first.json()).run.id;
      const replay = await admit();
      expect(replay.status).toBe(200);
      expect((await replay.json()).run.id).toBe(runId);
      await observed(runId, ["simulated", "failed", "uncertain"]);
      expect(attempt?.runId).toBe(runId);
      expect(run).toHaveBeenCalledTimes(1);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT state, retry_count, data FROM crewmunk_e3_jobs.job WHERE id=$1",
                [runId],
              )
            ).rows[0],
          { timeout: 8000, interval: 100 },
        )
        .toEqual({ state: "completed", retry_count: 0, data: { runId } });
      const result = await call(x.a, "GET", `${x.R}/runs/${runId}`);
      expect(result.status).toBe(200);
      const completed = (await result.json()).run;
      expect(completed).toMatchObject({
        id: runId,
        state: "simulated",
        receipt: {
          kind: "simulated",
          externalCalls: 0,
          modelTokens: null,
          modelLatencyMs: null,
          modelCostEur: null,
          artifactHash: createHash("sha256").update(JSON.stringify({ text })).digest("hex"),
        },
      });
      const receiptHash = createHash("sha256")
        .update(JSON.stringify(completed.receipt))
        .digest("hex");
      if (nativeQueuePhase === "first" || recordSecondHandoff) {
        expect(attempt).toBeDefined();
        const file = recordSecondHandoff
          ? path.join(context.stateRoot, "native-queue-second.json")
          : handoff;
        await writeFile(file, JSON.stringify({ ...attempt, requestPath: x.R, receiptHash }), {
          flag: "wx",
          mode: 0o600,
        });
      }
      if (previous) {
        expect(x.R).not.toBe(previous.requestPath);
        const first = await call(x.a, "GET", `${previous.requestPath}/runs/${previous.runId}`);
        expect(first.status).toBe(200);
        const saved = (await first.json()).run;
        expect(saved).toMatchObject({ id: previous.runId, state: "simulated" });
        expect(createHash("sha256").update(JSON.stringify(saved.receipt)).digest("hex")).toBe(
          previous.receiptHash,
        );
        expect(receiptHash).not.toBe(previous.receiptHash);
        const { rows } = await pool.query(
          "SELECT state, retry_count, data FROM crewmunk_e3_jobs.job WHERE id=$1",
          [previous.runId],
        );
        expect(rows).toEqual([
          { state: "completed", retry_count: 0, data: { runId: previous.runId } },
        ]);
      }
    } finally {
      try {
        await stop();
      } finally {
        if (nativeQueuePhase !== "first") await rm(stateDir, { recursive: true, force: true });
      }
    }
    const proof = {
      sameRunAcrossAdmissionJobAndBothIntents: true,
      crossCapsuleRefused: true,
      simulationReceiptOnly: true,
      queueRetries: 0,
      ...(nativeQueuePhase === "first" && {
        isolation: { phase: "first", firstHandoffRecorded: true },
      }),
      ...(previous && {
        isolation: {
          phase: "second",
          distinctRunSessionAndCapsule: true,
          foreignIntentReadRefused: true,
          previousQueueJobAndReceiptUnchanged: true,
        },
      }),
    };
    process.stdout.write(`CREWMUNK_NATIVE_QUEUE_RECEIPT=${JSON.stringify(proof)}\n`);
  },
  30000,
);

// E4-FILE-NATIF-01 extended to the admitted pilot: the server admits a metered run, the worker
// authorizes each Go call over its private socket, and the relay's fixture transport stands in
// for opencode.ai. No VM, no key, no external host.
it("E4-PILOT-ADMISSION-01 admet le pilote, autorise chaque appel Go et conclut completed", async () => {
  const e4 = (name: string) => fileURLToPath(new URL(`../e4/${name}`, import.meta.url));
  const fixtures = await import(e4("pilot-fixtures.mjs"));
  const { runGoPilotDriver } = await import(e4("go-pilot-driver.mjs"));
  const { createGoPilotExecutor } = await import(
    "../../apps/api/dist/workflow/go-pilot-executor.js"
  );
  const { parseGoPilotConfig, registerExecutionProfile } = await import(
    "../../apps/api/dist/workflow/go-pilot.js"
  );
  const cleanups: (() => Promise<unknown> | unknown)[] = [];
  const t = { after: (step: () => unknown) => cleanups.push(step) };
  // P2 lesson: a refused request left open is admitted by a later simulation server's scheduler,
  // and a queued run holds the suite's only slot. Both are released before the server stops, even
  // when the test fails; a second cancel of a closed one is refused and ignored.
  const releases: (() => Promise<unknown>)[] = [];
  // The version is read now: an admission or a run cancel bumps it past the one `prepared` saw.
  const close = async (open: Awaited<ReturnType<typeof prepared>>) =>
    call(open.a, "POST", `${open.R}/cancel`, {
      requestKey: randomUUID(),
      expectedVersion: (
        await pool.query("SELECT version FROM workflow_requests WHERE id=$1", [open.r.id])
      ).rows[0].version,
    });
  // The admission as the current client (representation 3) sends it; `call` is representation 2.
  const admitCurrent = (open: Awaited<ReturnType<typeof prepared>>) =>
    fetch(`${origin}${open.R}/tasks/pilot/runs`, {
      method: "POST",
      headers: {
        cookie: open.a,
        origin: context.webOrigin,
        "x-crewmunk-csrf": "1",
        "content-type": "application/json",
        "x-crewmunk-project-representation": "3",
      },
      body: JSON.stringify(open.admitBody),
    });
  // The registry is append-only (0064): a digest of its own, so disabling it touches no other test.
  const profileSha256 = createHash("sha256").update(randomUUID()).digest("hex");
  const gitBaseSha = "b".repeat(40);
  // A fresh organization and project: earlier tests leave budgeted runs without a binding in
  // the fixture organization, which by design quarantines every bound admission there.
  const organizationId = randomUUID();
  const projectId = randomUUID();
  const binding = randomUUID();
  const caps = [randomUUID(), randomUUID(), randomUUID()];
  const socketDir = await mkdtemp(path.join(await realpath(tmpdir()), "cm-e4-pilot-"));
  let runId: string | undefined;
  try {
    const [orgCap, projectCap, accountCap] = caps;
    const { a, b, c } = fixture.identities;
    await pool.query("INSERT INTO organizations(id,name) VALUES($1,'E4 pilot fixture')", [
      organizationId,
    ]);
    await pool.query("INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'E4 pilot')", [
      projectId,
      organizationId,
    ]);
    for (const [user, rights] of [
      [
        a.id,
        [
          "project.read",
          "project.submit_requests",
          "project.manage_workflow",
          "project.review_plans",
          "project.admit_recipe",
          "project.admit_metered_run",
        ],
      ],
      [b.id, ["project.read", "project.review_plans"]],
      // D16: c sets the rule, under a manage_workflow right lent by asRuleManager.
      [c.id, ["project.read"]],
    ] as const) {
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
    await setExecutionDrain(pool, true);
    try {
      await pool.query(
        `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
         VALUES ($1,'organization',$2,10000000),($3,'project',$4,10000000),
                ($5,'account',gen_random_uuid(),4500000)`,
        [orgCap, organizationId, projectCap, projectId, accountCap],
      );
      await pool.query(
        `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,
           account_cap_id) VALUES ($1,$2,$3,$4,$5)`,
        [binding, projectId, orgCap, projectCap, accountCap],
      );
    } finally {
      await setExecutionDrain(pool, false);
    }
    const executor = createGoPilotExecutor({ socketPath: path.join(socketDir, "worker.sock") });
    await executor.listen();
    cleanups.push(() => executor.close());
    app = buildApp(context, undefined, {
      ...context,
      simulationOnly: false,
      goPilot: parseGoPilotConfig({
        mode: "e4-go-pilot",
        profileSha256,
        gitBaseSha,
        projectIds: [projectId],
        maxRunCents: 450,
        attemptTimeoutMs: 600000,
        accountCapId: accountCap,
      }),
      executor,
    });
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    const e4Root = await fixtures.privateRoot(t);
    const { seen, fixture: transport } = await fixtures.fakeGo(t, e4Root);
    const pilotPlan = (): E3PlanPayload => ({
      format: "e3-plan-v1",
      budgetEur: 4.5,
      tasks: [task("pilot", 4.5)],
    });
    const x = await prepared(pilotPlan, projectId);
    releases.push(() => close(x));
    // E4-PILOT-PROFILE-01 (HAR01): a configured profile the registry does not know is refused
    // before anything is held, with its own code and text (D33) for the current client...
    const unknown = await admitCurrent(x);
    expect(unknown.status, "E4-PILOT-PROFILE-01 an unknown profile was admitted").toBe(422);
    expect((await unknown.json()).error).toEqual({
      code: "PROFILE_UNAVAILABLE",
      message: E3ErrorMessages.PROFILE_UNAVAILABLE,
    });
    // ...and as RISK_BLOCKED for a representation 2 client, whose strict schema predates the code.
    const older = await call(x.a, "POST", `${x.R}/tasks/pilot/runs`, x.admitBody);
    expect(older.status, "D33-REPR-02 a representation 2 client got a code it cannot read").toBe(
      422,
    );
    expect((await older.json()).error).toEqual({
      code: "RISK_BLOCKED",
      message: E3ErrorMessages.RISK_BLOCKED,
    });
    // D33: a model of this test's own, so that its qualified profiles are the only candidates.
    // The operator registers the configured profile, as the pilot stack does, and a qualified max
    // profile of the same harness and model, which this instance does not serve.
    const model = `d33-${randomUUID().slice(0, 8)}`;
    const maxProfile = createHash("sha256").update(randomUUID()).digest("hex");
    await registerExecutionProfile(pool, { mode: "e4-go-pilot", profileSha256 }, model);
    await pool.query(
      `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
       VALUES($1,'e4-go-pilot','opencode',$2,'max','evidence/d33/MAX_RESULT.json')`,
      [maxProfile, model],
    );
    // D33-QUALIFY-01: registered but not qualified, on an instance that does not qualify it.
    const unqualified = await admitCurrent(x);
    expect(unqualified.status, "D33-QUALIFY-01 an unqualified profile was admitted").toBe(422);
    expect((await unqualified.json()).error.message).toBe(E3ErrorMessages.PROFILE_UNAVAILABLE);
    // D33-PHASE-04 (ADR-016): the project turns Production after x's MVP revision was written;
    // y, written now, is a Production revision.
    await pool.query("UPDATE projects SET phase='production' WHERE id=$1", [projectId]);
    const y = await prepared(pilotPlan, projectId);
    releases.push(() => close(y));
    const phases = await pool.query(
      "SELECT request_id, phase FROM workflow_plans WHERE request_id=ANY($1::uuid[])",
      [[x.r.id, y.r.id]],
    );
    expect(
      Object.fromEntries(phases.rows.map((row) => [row.request_id, row.phase])),
      "D33-PHASE-04 each revision keeps the phase it was written under",
    ).toEqual({ [x.r.id]: "mvp", [y.r.id]: "production" });
    // D33-QUALIFY-01: the receipt reference is set once; the database stamps the moment, so a
    // run admitted before it is never relabelled as qualified.
    const qualifying = (await pool.query("SELECT clock_timestamp() AS at")).rows[0].at as Date;
    const qualify = (ref: string) =>
      pool.query("UPDATE execution_profiles SET receipt_ref=$2 WHERE profile_sha256=$1", [
        profileSha256,
        ref,
      ]);
    expect((await qualify("evidence/d33/LOW_RESULT.json")).rowCount).toBe(1);
    await expect(qualify("evidence/d33/OTHER_RESULT.json")).rejects.toMatchObject({
      code: "23514",
    });
    const calls: string[] = [];
    const driving = runGoPilotDriver(
      {
        socketPath: path.join(socketDir, "worker.sock"),
        profileSha256,
        stateRoot: e4Root,
        admission: fixtures.admission(),
        getKey: () => fixtures.KEY,
        getCostAssurance: () => fixtures.assurance(),
        // Inside the server's 600 s attempt deadline, which starts at the claim.
        attemptTimeoutMs: 590000,
        async drive(sandbox: { baseUrl: string; capability: string; attemptId: string }) {
          const send = fixtures.client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
          for (let n = 0; n < 2; n++) {
            const callId = randomUUID();
            calls.push(callId);
            expect((await send(fixtures.metered, { callId })).status).toBe(200);
          }
          return { guestBridgeRequests: 2, hostBridgeReceipts: 2 };
        },
      },
      transport,
    );
    // The executor holds the connected driver before the human admits the run.
    await new Promise((resolve) => setTimeout(resolve, 100));
    // D33-PHASE-04: x's MVP revision takes the lowest qualified effort, low, which this instance
    // serves, although the project is Production now.
    const admitted = await call(x.a, "POST", `${x.R}/tasks/pilot/runs`, x.admitBody);
    const admission = await admitted.json();
    expect(admitted.status, `E4-PILOT-ADMISSION-01 admission ${admission.error?.code}`).toBe(202);
    runId = admission.run.id as string;
    const receipt = await driving;
    expect(receipt.attemptId, "E4-PILOT-ADMISSION-01 the attempt is not the run").toBe(runId);
    expect(receipt.reconciliation).toEqual({
      guestBridgeRequests: 2,
      hostBridgeReceipts: 2,
      ledgerCalls: 2,
      relayRequests: 2,
      serverGrants: 2,
      consistent: true,
    });
    await observed(runId, ["completed", "failed", "uncertain"]);
    const facts = (
      await pool.query(
        `SELECT run.state, run.reason, run.receipt, run.execution_mode, run.execution_profile_sha256,
           run.git_base_sha, run.budget_spent_cents, run.budget_review_required,
           job.retry_limit, job.retry_count, job.expire_seconds
         FROM workflow_runs run JOIN crewmunk_e3_jobs.job job ON job.id=run.id WHERE run.id=$1`,
        [runId],
      )
    ).rows[0];
    expect(facts, "E4-PILOT-ADMISSION-01 pins and outcome").toMatchObject({
      state: "completed",
      reason: null,
      execution_mode: "e4-go-pilot",
      execution_profile_sha256: profileSha256,
      git_base_sha: gitBaseSha,
      budget_spent_cents: 0,
      budget_review_required: false,
      retry_limit: 0,
      retry_count: 0,
      expire_seconds: 720,
      receipt: {
        kind: "e4-go-pilot",
        taskKey: "pilot",
        attemptId: runId,
        profileSha256,
        gitBaseSha,
        goCalls: 2,
        notSentCalls: 0,
        modelCostEur: 0,
      },
    });
    const intents = await pool.query(
      `SELECT effect_key, kind, state, observed_cost_cents FROM workflow_effect_intents
       WHERE run_id=$1 ORDER BY effect_key`,
      [runId],
    );
    expect(intents.rows).toEqual(
      [...calls].sort().map((key) => ({
        effect_key: key,
        kind: "go_pilot_call",
        state: "observed",
        observed_cost_cents: 0,
      })),
    );
    expect(seen.requests).toHaveLength(2);
    const ledger = JSON.parse(await readFile(path.join(e4Root, "budget.json"), "utf8"));
    expect(ledger.attempts.map((a: { id: string }) => a.id)).toEqual([runId]);
    // The current client sees completed; a representation-2 client sees an outcome to check.
    const current = await fetch(`${origin}${x.R}/runs/${runId}`, {
      headers: { cookie: x.a, "x-crewmunk-project-representation": "3" },
    });
    expect((await current.json()).run).toMatchObject({ state: "completed" });
    const legacy = await call(x.a, "GET", `${x.R}/runs/${runId}`);
    expect((await legacy.json()).run).toMatchObject({
      state: "uncertain",
      reason: "RECOVERY_REQUIRED",
      receipt: null,
    });
    // D33-PHASE-04: y's Production revision takes the highest qualified effort, max, which this
    // instance does not serve: refused, never run at low instead.
    // The refusal says so: the phase's profile is qualified, this instance serves another one.
    const production = await admitCurrent(y);
    expect(production.status, "D33-PHASE-04 a Production revision ran below its max").toBe(422);
    expect((await production.json()).error, "D33-PHASE-05 the refusal hides why").toEqual({
      code: "PROFILE_UNAVAILABLE",
      message: E3ErrorDetails.PROFILE_NOT_SERVED.message,
    });
    // The project is MVP again: revisions written from now on take low.
    await pool.query("UPDATE projects SET phase='mvp' WHERE id=$1", [projectId]);
    // D33-EFFORT-03: the cost estimate counts the effort the revision's phase picks: low holds
    // EUR 0.25 a call, so a maximum below one call is refused before anything is held.
    const cheap = await prepared(
      () => ({ format: "e3-plan-v1", budgetEur: 0.24, tasks: [task("pilot", 0.24)] }),
      projectId,
    );
    releases.push(() => close(cheap));
    const underpriced = await admitCurrent(cheap);
    expect(
      [underpriced.status, (await underpriced.json()).error],
      "D33-EFFORT-03 a task below one call at low was admitted",
    ).toEqual([409, { code: "BUDGET_EXHAUSTED", message: E3ErrorDetails.BELOW_ONE_CALL.message }]);
    const held = await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [cheap.r.id]);
    expect(held.rowCount, "D33-EFFORT-03 the refused task holds a run").toBe(0);
    expect((await close(cheap)).status, "D33-EFFORT-03 a refused request stays open").toBe(200);
    // E4-PILOT-PROFILE-02 (D33): a profile disabled while its admitted run waits in the queue is
    // refused at the claim; the run never reaches the executor. The job is deferred so the run
    // waits; the scheduler may admit z before the human does, either way z has one queued run.
    await pool.query(`
      CREATE FUNCTION d33_qa_defer_pilot_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.start_after := clock_timestamp() + interval '1 hour';
        RETURN NEW;
      END $$;
      CREATE TRIGGER d33_qa_defer_pilot_job BEFORE INSERT ON crewmunk_e3_jobs.job
        FOR EACH ROW EXECUTE FUNCTION d33_qa_defer_pilot_job();
    `);
    let waiting: string;
    try {
      const z = await prepared(pilotPlan, projectId);
      // Registered before any assertion on z: a queued z run left behind would hold the suite's
      // only slot, and z left open would be admitted by a later simulation server.
      releases.push(async () => {
        const { rows } = await pool.query(
          "SELECT id FROM workflow_runs WHERE request_id=$1 AND state='queued'",
          [z.r.id],
        );
        for (const { id } of rows)
          await call(z.a, "POST", `${z.R}/runs/${id}/cancel`, { requestKey: randomUUID() });
        await close(z);
      });
      const queued = await call(z.a, "POST", `${z.R}/tasks/pilot/runs`, z.admitBody);
      expect([202, 409], "E4-PILOT-PROFILE-02 z was not admitted").toContain(queued.status);
      const zRuns = await pool.query("SELECT id, state FROM workflow_runs WHERE request_id=$1", [
        z.r.id,
      ]);
      expect(zRuns.rows.map((row) => row.state)).toEqual(["queued"]);
      waiting = zRuns.rows[0].id;
    } finally {
      await pool.query(`
        DROP TRIGGER d33_qa_defer_pilot_job ON crewmunk_e3_jobs.job;
        DROP FUNCTION d33_qa_defer_pilot_job();
      `);
    }
    await pool.query(
      "UPDATE execution_profiles SET disabled_at=clock_timestamp() WHERE profile_sha256=$1",
      [profileSha256],
    );
    await makeEligible(waiting);
    await observed(waiting, ["failed", "uncertain", "completed"]);
    const atClaim = await pool.query(
      "SELECT state, reason, started_at FROM workflow_runs WHERE id=$1",
      [waiting],
    );
    expect(atClaim.rows[0], "E4-PILOT-PROFILE-02 a disabled profile was claimed").toEqual({
      state: "failed",
      reason: "CONTEXT_CHANGED",
      started_at: null,
    });
    expect(seen.requests, "E4-PILOT-PROFILE-02 a Go call left after the disable").toHaveLength(2);
    // E4-PILOT-PROFILE-01: once disabled, the profile admits nothing more (the claim above freed
    // the slot), and the run it pinned keeps its receipt; the registry keeps the row (ADR-016).
    const w = await prepared(pilotPlan, projectId);
    releases.push(() => close(w));
    const disabled = await admitCurrent(w);
    expect(disabled.status, "E4-PILOT-PROFILE-01 a disabled profile was admitted").toBe(422);
    expect((await disabled.json()).error.message).toBe(E3ErrorMessages.PROFILE_UNAVAILABLE);
    for (const open of [y, w])
      expect((await close(open)).status, "E4-PILOT-PROFILE-01 a refused request stays open").toBe(
        200,
      );
    const kept = await fetch(`${origin}${x.R}/runs/${runId}`, {
      headers: { cookie: x.a, "x-crewmunk-project-representation": "3" },
    });
    expect((await kept.json()).run).toMatchObject({
      state: "completed",
      receipt: { kind: "e4-go-pilot", attemptId: runId, profileSha256, goCalls: 2 },
    });
    // D33-WORK-01: the request's runs carry the pinned profile Usage names (x's MVP revision, run
    // after the qualification), for the current client only; representation 2's schema has none.
    const readX = async (headers: Record<string, string>) =>
      (await (await fetch(`${origin}${x.R}`, { headers: { cookie: x.a, ...headers } })).json())
        .request.runs as { id: string; profile?: unknown }[];
    expect(
      (await readX({ "x-crewmunk-project-representation": "3" })).find((r) => r.id === runId)
        ?.profile,
      "D33-WORK-01 the request read lost the run's profile",
    ).toEqual({ mode: "e4-go-pilot", model, effort: "low", phase: "mvp", qualified: true });
    for (const row of await readX({ "x-crewmunk-project-representation": "2" }))
      expect(row, "D33-WORK-01 representation 2 got a profile").not.toHaveProperty("profile");
    // D33-PLAN-01: the plan names the phase its revision was written under, which picks the
    // effort; representation 2's strict plan schema has no such field.
    const planX = async (representation: string) =>
      (
        await (
          await fetch(`${origin}${x.R}`, {
            headers: { cookie: x.a, "x-crewmunk-project-representation": representation },
          })
        ).json()
      ).request.plan;
    expect((await planX("3")).phase, "D33-PLAN-01 the plan lost its phase").toBe("mvp");
    expect(await planX("2"), "D33-PLAN-01 representation 2 got a phase").not.toHaveProperty(
      "phase",
    );
    const registered = await pool.query(
      `SELECT mode, harness, model, effort, receipt_ref, qualified_at>=$2 AS stamped,
         disabled_at IS NOT NULL AS disabled
       FROM execution_profiles WHERE profile_sha256=$1`,
      [profileSha256, qualifying],
    );
    expect(registered.rows).toEqual([
      {
        mode: "e4-go-pilot",
        harness: "opencode",
        model,
        effort: "low",
        receipt_ref: "evidence/d33/LOW_RESULT.json",
        stamped: true,
        disabled: true,
      },
    ]);
  } finally {
    for (const release of releases) await release().catch(() => undefined);
    await stop();
    for (const step of cleanups.reverse()) await step();
    await rm(socketDir, { recursive: true, force: true });
  }
}, 60000);

// T1 (LAUNCHER_LOT_PLAN §2): one pilot server serves both qualified profiles over its one socket.
// Each task runs on the profile its harness picks, pinned at admission; a Pi profile disabled
// while its run waits stops that run at the claim, and OpenCode goes on. Fixture transport only.
it("TWO-ADMIT-01 pins each task's own profile on a two-harness server; a disabled Pi profile stops only Pi", async () => {
  const e4 = (name: string) => fileURLToPath(new URL(`../e4/${name}`, import.meta.url));
  const fixtures = await import(e4("pilot-fixtures.mjs"));
  const { runGoPilotDriver } = await import(e4("go-pilot-driver.mjs"));
  const { createGoPilotExecutor } = await import(
    "../../apps/api/dist/workflow/go-pilot-executor.js"
  );
  const { parseGoPilotConfig, registerExecutionProfile } = await import(
    "../../apps/api/dist/workflow/go-pilot.js"
  );
  const cleanups: (() => Promise<unknown> | unknown)[] = [];
  const t = { after: (step: () => unknown) => cleanups.push(step) };
  // The registry is append-only (0064): digests and a model of this test's own.
  const digest = () => createHash("sha256").update(randomUUID()).digest("hex");
  const [e4Sha, piSha] = [digest(), digest()];
  const model = `two-${randomUUID().slice(0, 8)}`;
  const organizationId = randomUUID();
  const projectId = randomUUID();
  const binding = randomUUID();
  const [orgCap, projectCap, accountCap] = [randomUUID(), randomUUID(), randomUUID()];
  const socketPath = path.join(
    await mkdtemp(path.join(await realpath(tmpdir()), "cm-two-harness-")),
    "worker.sock",
  );
  let open: Awaited<ReturnType<typeof prepared>> | undefined;
  try {
    const { a, b, c } = fixture.identities;
    await pool.query("INSERT INTO organizations(id,name) VALUES($1,'Two-harness fixture')", [
      organizationId,
    ]);
    // The two-harness stack's D34 step: both harnesses allowed, OpenCode the revisions' default.
    await pool.query(
      `INSERT INTO projects(id,organization_id,name,harness_default,harness_allowed)
       VALUES($1,$2,'Two-harness','opencode','{opencode,pi}')`,
      [projectId, organizationId],
    );
    for (const [user, rights] of [
      [
        a.id,
        [
          "project.read",
          "project.submit_requests",
          "project.manage_workflow",
          "project.review_plans",
          "project.admit_recipe",
          "project.admit_metered_run",
        ],
      ],
      [b.id, ["project.read", "project.review_plans"]],
      [c.id, ["project.read"]],
    ] as const) {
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
    await setExecutionDrain(pool, true);
    try {
      // One project cap for both harnesses, the Pi bound (EUR 2.50), under the one account cap.
      await pool.query(
        `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
         VALUES ($1,'organization',$2,10000000),($3,'project',$4,2500000),
                ($5,'account',gen_random_uuid(),4500000)`,
        [orgCap, organizationId, projectCap, projectId, accountCap],
      );
      await pool.query(
        `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,
           account_cap_id) VALUES ($1,$2,$3,$4,$5)`,
        [binding, projectId, orgCap, projectCap, accountCap],
      );
    } finally {
      await setExecutionDrain(pool, false);
    }
    // Both profiles registered, then qualified once (0065), as the two-harness stack does; both
    // disabled at the end, so no later test meets a qualified Pi profile (D56 answer 3).
    cleanups.push(() =>
      pool.query(
        `UPDATE execution_profiles SET disabled_at=clock_timestamp()
         WHERE profile_sha256=ANY($1::text[]) AND disabled_at IS NULL`,
        [[e4Sha, piSha]],
      ),
    );
    for (const [mode, profileSha256] of [
      ["e4-go-pilot", e4Sha],
      ["pi-go-qualification", piSha],
    ] as const) {
      await registerExecutionProfile(pool, { mode, profileSha256 }, model);
      await pool.query(
        "UPDATE execution_profiles SET receipt_ref='evidence/two/QUALIFIED.json' WHERE profile_sha256=$1",
        [profileSha256],
      );
    }
    const executor = createGoPilotExecutor({ socketPath });
    await executor.listen();
    cleanups.push(() => executor.close());
    app = buildApp(context, undefined, {
      ...context,
      simulationOnly: false,
      goPilot: parseGoPilotConfig({
        mode: "e4-go-pilot",
        profileSha256: e4Sha,
        gitBaseSha: "b".repeat(40),
        projectIds: [projectId],
        maxRunCents: 250,
        attemptTimeoutMs: 600000,
        accountCapId: accountCap,
        secondProfile: { mode: "pi-go-qualification", profileSha256: piSha, maxRunCents: 250 },
      }),
      executor,
    });
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    // One plan, one task per harness.
    const x = await prepared(
      () => ({
        format: "e3-plan-v1",
        budgetEur: 5,
        tasks: [
          { ...task("opencode", 2.5), harness: "opencode" },
          { ...task("pi", 2.5), harness: "pi" },
        ],
      }),
      projectId,
    );
    open = x;
    const admit = async (taskKey: string) => {
      const { version } = (
        await pool.query("SELECT version FROM workflow_requests WHERE id=$1", [x.r.id])
      ).rows[0];
      const response = await fetch(`${origin}${x.R}/tasks/${taskKey}/runs`, {
        method: "POST",
        headers: {
          cookie: x.a,
          origin: context.webOrigin,
          "x-crewmunk-csrf": "1",
          "content-type": "application/json",
          "x-crewmunk-project-representation": "3",
        },
        body: JSON.stringify({
          ...x.admitBody,
          requestKey: randomUUID(),
          expectedVersion: version,
        }),
      });
      return { status: response.status, body: await response.json() };
    };
    const pins = async (id: string) =>
      (
        await pool.query(
          `SELECT state, reason, started_at, execution_mode, execution_profile_sha256, receipt
           FROM workflow_runs WHERE id=$1`,
          [id],
        )
      ).rows[0];
    // The Pi task's run waits in the queue (its job deferred), pinned to the Pi profile.
    await pool.query(`
      CREATE FUNCTION two_qa_defer_pilot_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.start_after := clock_timestamp() + interval '1 hour';
        RETURN NEW;
      END $$;
      CREATE TRIGGER two_qa_defer_pilot_job BEFORE INSERT ON crewmunk_e3_jobs.job
        FOR EACH ROW EXECUTE FUNCTION two_qa_defer_pilot_job();
    `);
    let piRun: string;
    try {
      const queued = await admit("pi");
      expect(queued.status, `TWO-ADMIT-01 Pi admission ${queued.body.error?.code}`).toBe(202);
      piRun = queued.body.run.id;
    } finally {
      await pool.query(`
        DROP TRIGGER two_qa_defer_pilot_job ON crewmunk_e3_jobs.job;
        DROP FUNCTION two_qa_defer_pilot_job();
      `);
    }
    expect(await pins(piRun), "TWO-ADMIT-01 the Pi task's run pins").toMatchObject({
      state: "queued",
      execution_mode: "pi-go-qualification",
      execution_profile_sha256: piSha,
    });
    // Disabled while its run waits: the claim refuses it, before the executor (ADR-016).
    await pool.query(
      "UPDATE execution_profiles SET disabled_at=clock_timestamp() WHERE profile_sha256=$1",
      [piSha],
    );
    await makeEligible(piRun);
    await observed(piRun, ["failed", "uncertain", "completed"]);
    expect(await pins(piRun), "TWO-ADMIT-01 a disabled Pi profile was claimed").toMatchObject({
      state: "failed",
      reason: "CONTEXT_CHANGED",
      started_at: null,
    });
    // A new Pi admission is refused, never run on OpenCode instead.
    const refused = await admit("pi");
    expect(
      [refused.status, refused.body.error?.code],
      "TWO-ADMIT-01 a disabled Pi profile was admitted",
    ).toEqual([422, "PROFILE_UNAVAILABLE"]);
    // OpenCode goes on: its task runs on the E4 profile, driven by the E4 lot.
    const e4Root = await fixtures.privateRoot(t);
    const { seen, fixture: transport } = await fixtures.fakeGo(t, e4Root);
    const driving = runGoPilotDriver(
      {
        socketPath,
        profileSha256: e4Sha,
        stateRoot: e4Root,
        admission: fixtures.admission(),
        getKey: () => fixtures.KEY,
        getCostAssurance: () => fixtures.assurance(),
        attemptTimeoutMs: 590000,
        async drive(sandbox: { baseUrl: string; capability: string }) {
          const send = fixtures.client(sandbox.baseUrl.replace(/\/v1$/, ""), sandbox.capability);
          expect((await send(fixtures.metered, { callId: randomUUID() })).status).toBe(200);
          return { guestBridgeRequests: 1, hostBridgeReceipts: 1 };
        },
      },
      transport,
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    const admitted = await admit("opencode");
    expect(admitted.status, `TWO-ADMIT-01 OpenCode admission ${admitted.body.error?.code}`).toBe(
      202,
    );
    const e4Run = admitted.body.run.id as string;
    expect((await driving).attemptId, "TWO-ADMIT-01 the E4 attempt is not the run").toBe(e4Run);
    await observed(e4Run, ["completed", "failed", "uncertain"]);
    expect(await pins(e4Run), "TWO-ADMIT-01 the OpenCode task's run").toMatchObject({
      state: "completed",
      execution_mode: "e4-go-pilot",
      execution_profile_sha256: e4Sha,
      receipt: { kind: "e4-go-pilot", profileSha256: e4Sha, goCalls: 1 },
    });
    expect(seen.requests, "TWO-ADMIT-01 a Go call left for the Pi run").toHaveLength(1);
    // Usage names each run's own profile.
    const usage = await (
      await fetch(`${origin}/api/e3/projects/${projectId}/usage`, {
        headers: { cookie: x.a, "x-crewmunk-project-representation": "3" },
      })
    ).json();
    expect(
      Object.fromEntries(
        usage.project.runs.map((run: { id: string; profile: { mode: string } }) => [
          run.id,
          run.profile.mode,
        ]),
      ),
      "TWO-ADMIT-01 Usage lost a run's profile",
    ).toEqual({ [piRun]: "pi-go-qualification", [e4Run]: "e4-go-pilot" });
  } finally {
    if (open) {
      const { version } = (
        await pool.query("SELECT version FROM workflow_requests WHERE id=$1", [open.r.id])
      ).rows[0];
      await call(open.a, "POST", `${open.R}/cancel`, {
        requestKey: randomUUID(),
        expectedVersion: version,
      }).catch(() => undefined);
    }
    await stop();
    for (const step of cleanups.reverse()) await step();
    await rm(path.dirname(socketPath), { recursive: true, force: true });
  }
}, 60000);

// ---- D65 Go bridge (E9_PATH_PLAN.md §1.6): BR-ENV-01, BR-RECON-01, BRIDGE-RB-01 ----
// A driver that speaks the worker socket's frames with no relay, so each call's grant and outcome
// are the test's to script. The real driver, relay and tunnel run in quality/vps/bridge-local.mjs.
type Frame = Record<string, unknown>;
async function frameDriver(socketPath: string) {
  const { createConnection } = await import("node:net");
  const socket = createConnection(socketPath);
  await once(socket, "connect");
  socket.setEncoding("utf8");
  const frames: Frame[] = [];
  let buffer = "";
  let wake = () => {};
  socket.on("data", (chunk: string) => {
    buffer += chunk;
    for (let at = buffer.indexOf("\n"); at >= 0; at = buffer.indexOf("\n")) {
      frames.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
    }
    wake();
  });
  socket.on("close", () => wake());
  const take = async (match: (frame: Frame) => boolean) => {
    for (;;) {
      const at = frames.findIndex(match);
      if (at >= 0) return frames.splice(at, 1)[0] as Frame;
      if (socket.destroyed) throw new Error("driver socket closed");
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  };
  let request = 0;
  const send = (frame: Frame) => socket.write(`${JSON.stringify(frame)}\n`);
  return {
    socket,
    start: async () => String((await take((frame) => frame.type === "start")).runId),
    async authorize(callId: string) {
      const requestId = ++request;
      send({ type: "authorize", callId, requestId });
      const reply = await take((frame) => frame.requestId === requestId);
      return reply.type === "grant" ? undefined : String(reply.code);
    },
    async outcome(callId: string, outcome: "settled" | "unsent", usage?: unknown) {
      const requestId = ++request;
      send({ type: "outcome", callId, requestId, outcome, ...(usage ? { usage } : {}) });
      await take((frame) => frame.type === "recorded" && frame.requestId === requestId);
    },
    // E10 lot 4 (D82): a finished attempt may name its exported candidate and suggest checks.
    finish(
      attemptId: string,
      format: string,
      outcomes: string[],
      extra: { candidate?: unknown; extraChecks?: unknown; check?: unknown } = {},
    ) {
      send({
        type: "finished",
        receipt: {
          format,
          attemptId,
          attemptStatus: "finished",
          calls: outcomes.map((outcome) => ({ outcome })),
          reconciliation: { consistent: true },
          ...(extra.candidate !== undefined && { candidate: extra.candidate }),
          // D82: a check run's test result, run by the host on its parent's candidate.
          ...(extra.check !== undefined && { check: extra.check }),
        },
        ...(extra.extraChecks !== undefined && { extraChecks: extra.extraChecks }),
      });
    },
    // The start frame of the next attempt, whole.
    startFrame: async () => take((frame) => frame.type === "start"),
  };
}
const goUsage = {
  model: "deepseek-v4.1-flash",
  promptTokens: 4,
  completionTokens: 2,
  costUsd: 0,
  listCostUsd: 0.002,
  allowanceUsd: 0.003,
  billingSource: "go",
};
const GO_TARGET_LOCK = "SELECT pg_advisory_xact_lock(hashtextextended('crewmunk-go-target',0))";
const COUNTED_GO_CALLS =
  "SELECT count(*)::int AS n FROM workflow_effect_intents WHERE kind='go_pilot_call' AND state<>'not_sent'";
const bridgePoll = { timeout: 10000, interval: 50 };
// Whether a session waits on the given backend.
const waitsOn = async (pid: number) =>
  (
    await pool.query(
      "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) AS waiting",
      [pid],
    )
  ).rows[0].waiting as boolean;
const intentsOf = async (keys: string[]) =>
  (
    await pool.query(
      `SELECT effect_key, state, observed_cost_cents FROM workflow_effect_intents
       WHERE effect_key=ANY($1::text[]) ORDER BY array_position($1::text[], effect_key)`,
      [keys],
    )
  ).rows;

// One fresh organisation with one account cap, its projects, both harnesses' qualified profiles,
// and the staged server in a pilot mode. Everything is released, and both profiles disabled, at
// the end: a qualified Pi profile left enabled would change later revisions' harness (D34).
async function bridgeLab() {
  const { createGoPilotExecutor } = await import(
    "../../apps/api/dist/workflow/go-pilot-executor.js"
  );
  const { parseGoPilotConfig } = await import("../../apps/api/dist/workflow/go-pilot.js");
  const cleanups: (() => Promise<unknown> | unknown)[] = [];
  const releases: (() => Promise<unknown>)[] = [];
  const organizationId = randomUUID();
  const orgCap = randomUUID();
  const accountCap = randomUUID();
  const model = `d65-${randomUUID().slice(0, 8)}`;
  const digest = () => createHash("sha256").update(randomUUID()).digest("hex");
  const profiles = { "e4-go-pilot": digest(), "pi-go-qualification": digest() } as const;
  await pool.query("INSERT INTO organizations(id,name) VALUES($1,'D65 bridge')", [organizationId]);
  for (const [mode, sha] of Object.entries(profiles))
    await pool.query(
      `INSERT INTO execution_profiles(profile_sha256,mode,harness,model,effort,receipt_ref)
       VALUES($1,$2,$3,$4,'low','evidence/d65/RESULT.json')`,
      [sha, mode, mode === "pi-go-qualification" ? "pi" : "opencode", model],
    );
  cleanups.push(() =>
    pool.query(
      "UPDATE execution_profiles SET disabled_at=clock_timestamp() WHERE profile_sha256=ANY($1::text[])",
      [Object.values(profiles)],
    ),
  );
  const { a, b, c } = fixture.identities;
  await pool.query(
    "INSERT INTO organization_memberships(organization_id,user_id) VALUES ($1,$2),($1,$3),($1,$4)",
    [organizationId, a.id, b.id, c.id],
  );
  let first = true;
  // A project of the organisation, its default harness set (the D34 step) and its own cap.
  async function project(harness: "opencode" | "pi", capMicros: number) {
    const projectId = randomUUID();
    await pool.query(
      "INSERT INTO projects(id,organization_id,name,harness_default) VALUES($1,$2,'D65 bridge',$3)",
      [projectId, organizationId, harness],
    );
    for (const [user, rights] of [
      [
        a.id,
        [
          "project.read",
          "project.submit_requests",
          "project.manage_workflow",
          "project.review_plans",
          "project.admit_recipe",
          "project.admit_metered_run",
        ],
      ],
      [b.id, ["project.read", "project.review_plans"]],
      [c.id, ["project.read"]],
    ] as const) {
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
    const projectCap = randomUUID();
    await setExecutionDrain(pool, true);
    try {
      if (first)
        await pool.query(
          `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
           VALUES ($1,'organization',$2,10000000),($3,'account',gen_random_uuid(),4500000)`,
          [orgCap, organizationId, accountCap],
        );
      first = false;
      await pool.query(
        "INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros) VALUES ($1,'project',$2,$3)",
        [projectCap, projectId, capMicros],
      );
      await pool.query(
        `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,
           account_cap_id) VALUES (gen_random_uuid(),$1,$2,$3,$4)`,
        [projectId, orgCap, projectCap, accountCap],
      );
    } finally {
      await setExecutionDrain(pool, false);
    }
    return projectId;
  }
  // The staged server's pilot mode, as main.ts builds it for staging-go-pilot.
  async function serve(
    mode: keyof typeof profiles,
    projectIds: string[],
    extra: Record<string, unknown> = {},
  ) {
    const socketDir = await mkdtemp(path.join(await realpath(tmpdir()), "cm-d65-"));
    cleanups.push(() => rm(socketDir, { recursive: true, force: true }));
    const socketPath = path.join(socketDir, "worker.sock");
    const config = parseGoPilotConfig({
      mode,
      profileSha256: profiles[mode],
      gitBaseSha: "b".repeat(40),
      projectIds,
      maxRunCents: mode === "pi-go-qualification" ? 250 : 450,
      attemptTimeoutMs: 600000,
      accountCapId: accountCap,
      ...extra,
    });
    const executor = createGoPilotExecutor({ socketPath });
    await executor.listen();
    app = buildApp(context, undefined, {
      ...context,
      simulationOnly: false,
      goPilot: config,
      executor,
    });
    app.addHook("onClose", () => executor.close());
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    return { socketPath, config };
  }
  // An approved one-task request whose task is the metered pilot task, released at the end.
  async function request(projectId: string, eur: number, harness?: "opencode" | "pi") {
    const x = await prepared(
      () => ({
        format: "e3-plan-v1",
        budgetEur: eur,
        tasks: [{ ...task("pilot", eur), ...(harness && { harness }) }],
      }),
      projectId,
    );
    releases.push(async () => {
      const { rows } = await pool.query(
        "SELECT id FROM workflow_runs WHERE request_id=$1 AND state='queued'",
        [x.r.id],
      );
      for (const { id } of rows)
        await call(x.a, "POST", `${x.R}/runs/${id}/cancel`, { requestKey: randomUUID() });
      const { rows: version } = await pool.query(
        "SELECT version FROM workflow_requests WHERE id=$1",
        [x.r.id],
      );
      await call(x.a, "POST", `${x.R}/cancel`, {
        requestKey: randomUUID(),
        expectedVersion: version[0]?.version,
      });
    });
    return x;
  }
  // Connects a frame driver, then admits: the driver is the one the run starts on.
  async function admit(
    socketPath: string,
    projectId: string,
    eur: number,
    harness?: "opencode" | "pi",
  ) {
    const driver = await frameDriver(socketPath);
    // The executor takes the connection before the human admits the run.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const x = await request(projectId, eur, harness);
    const admitted = await call(x.a, "POST", `${x.R}/tasks/pilot/runs`, x.admitBody);
    const body = await admitted.json();
    expect(admitted.status, `D65 admission ${body.error?.code}`).toBe(202);
    const runId = body.run.id as string;
    expect(await driver.start()).toBe(runId);
    return { driver, runId, x };
  }
  const run = async (id: string) =>
    (
      await pool.query(
        `SELECT state, reason, started_at, local_dispatch_generation, budget_spent_cents,
           budget_review_required FROM workflow_runs WHERE id=$1`,
        [id],
      )
    ).rows[0];
  async function cleanup() {
    for (const release of releases) await release().catch(() => undefined);
    await stop();
    for (const step of cleanups.reverse()) await step();
  }
  return {
    project,
    serve,
    request,
    admit,
    run,
    cleanup,
    profiles,
    accountCap,
    organizationId,
    model,
  };
}

it("BR-ENV-01 counts E9's Go calls across an OpenCode and a Pi run, under the Go target's lock", async () => {
  const lab = await bridgeLab();
  const pause = 6_506_501;
  let paused = false;
  try {
    const opencode = await lab.project("opencode", 4_500_000);
    const pi = await lab.project("pi", 2_500_000);
    // The suite's earlier pilot runs counted calls of their own: E9's envelope is 3 more.
    const base = (await pool.query(COUNTED_GO_CALLS)).rows[0].n as number;
    const envelopeCalls = base + 3;
    const [c1, c2, c3, c4, c5] = [
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
      randomUUID(),
    ];

    const first = await lab.serve("e4-go-pilot", [opencode], { envelopeCalls });
    const a = await lab.admit(first.socketPath, opencode, 4.5);
    // A call proven unsent does not count.
    expect(await a.driver.authorize(c1)).toBeUndefined();
    await a.driver.outcome(c1, "unsent");
    // Barrier before the lock: while a holder of the Go target (another preparation, an Iris
    // admission) has it, the next call waits and nothing is prepared for it.
    const holder = await pool.connect();
    try {
      await holder.query("BEGIN");
      await holder.query(GO_TARGET_LOCK);
      const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const granted = a.driver.authorize(c2);
      await expect.poll(() => waitsOn(holderPid), bridgePoll).toBe(true);
      expect(await intentsOf([c2]), "BR-ENV-01 prepared without the Go target").toEqual([]);
      await holder.query("COMMIT");
      expect(await granted).toBeUndefined();
    } finally {
      holder.release();
    }
    await a.driver.outcome(c2, "settled", goUsage);
    // Barrier after the lock: a preparation keeps the Go target until its intent commits, so the
    // next holder counts it; two preparations can never both read the same count.
    await pool.query(`
      CREATE FUNCTION d65_qa_pause_intent() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.effect_key='${c3}' THEN PERFORM pg_advisory_xact_lock(${pause}); END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER d65_qa_pause_intent AFTER INSERT ON workflow_effect_intents
        FOR EACH ROW EXECUTE FUNCTION d65_qa_pause_intent();
    `);
    paused = true;
    const pauser = await pool.connect();
    const next = await pool.connect();
    try {
      await pauser.query("SELECT pg_advisory_lock($1)", [pause]);
      const pauserPid = (await pauser.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const nextPid = (await next.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
      const granted = a.driver.authorize(c3);
      await expect.poll(() => waitsOn(pauserPid), bridgePoll).toBe(true);
      await next.query("BEGIN");
      const counted = next.query(GO_TARGET_LOCK).then(() => next.query(COUNTED_GO_CALLS));
      await expect
        .poll(
          async () =>
            (await pool.query("SELECT cardinality(pg_blocking_pids($1)) > 0 AS waiting", [nextPid]))
              .rows[0].waiting,
          bridgePoll,
        )
        .toBe(true);
      await pauser.query("SELECT pg_advisory_unlock($1)", [pause]);
      expect((await counted).rows[0].n, "BR-ENV-01 a count missed a prepared call").toBe(base + 2);
      await next.query("COMMIT");
      expect(await granted).toBeUndefined();
    } finally {
      await next.query("ROLLBACK").catch(() => undefined);
      next.release();
      pauser.release();
    }
    await a.driver.outcome(c3, "settled", goUsage);
    a.driver.finish(a.runId, "crewmunk-go-pilot-receipt-v1", ["unsent", "settled", "settled"]);
    await observed(a.runId, ["completed", "failed", "uncertain"]);
    expect(await lab.run(a.runId)).toMatchObject({ state: "completed", reason: null });
    await stop();

    // The Pi server on the same database: one Go target, one envelope for both harnesses.
    const second = await lab.serve("pi-go-qualification", [pi], { envelopeCalls });
    const b = await lab.admit(second.socketPath, pi, 2.5);
    expect(await b.driver.authorize(c4)).toBeUndefined();
    await b.driver.outcome(c4, "settled", goUsage);
    expect(await b.driver.authorize(c5), "BR-ENV-01 a call past the envelope").toBe(
      "ENVELOPE_EXHAUSTED",
    );
    expect(await intentsOf([c5]), "BR-ENV-01 the refused call left an intent").toEqual([]);
    b.driver.finish(b.runId, "crewmunk-pi-go-receipt-v1", ["settled"]);
    await observed(b.runId, ["completed", "failed", "uncertain"]);
    expect(await lab.run(b.runId)).toMatchObject({ state: "completed", reason: null });
    expect(await intentsOf([c1, c2, c3, c4])).toEqual([
      { effect_key: c1, state: "not_sent", observed_cost_cents: null },
      { effect_key: c2, state: "observed", observed_cost_cents: 0 },
      { effect_key: c3, state: "observed", observed_cost_cents: 0 },
      { effect_key: c4, state: "observed", observed_cost_cents: 0 },
    ]);
    expect((await pool.query(COUNTED_GO_CALLS)).rows[0].n).toBe(envelopeCalls);
  } finally {
    if (paused)
      await pool.query(`
        DROP TRIGGER d65_qa_pause_intent ON workflow_effect_intents;
        DROP FUNCTION d65_qa_pause_intent();
      `);
    await lab.cleanup();
  }
}, 60000);

it("BR-RECON-01 go-reconcile settles an unknown Go call from the Mac ledger's line, and only that", async () => {
  const { reconcileGoCall } = await import("../../apps/api/dist/go-bridge.js");
  const { parseGoPilotConfig } = await import("../../apps/api/dist/workflow/go-pilot.js");
  const lab = await bridgeLab();
  try {
    const projectId = await lab.project("opencode", 4_500_000);
    const { socketPath, config } = await lab.serve("e4-go-pilot", [projectId]);
    // W: a call settled through the driver, an intent that is not unknown.
    const callW = randomUUID();
    const w = await lab.admit(socketPath, projectId, 4.5);
    expect(await w.driver.authorize(callW)).toBeUndefined();
    await w.driver.outcome(callW, "settled", goUsage);
    w.driver.finish(w.runId, "crewmunk-go-pilot-receipt-v1", ["settled"]);
    await observed(w.runId, ["completed", "failed", "uncertain"]);
    // U: the tunnel is cut after the grant, before any outcome: the call is unknown.
    const callU = randomUUID();
    const u = await lab.admit(socketPath, projectId, 4.5);
    expect(await u.driver.authorize(callU)).toBeUndefined();
    u.driver.socket.destroy();
    await observed(u.runId, ["completed", "failed", "uncertain"]);
    expect(await lab.run(u.runId)).toMatchObject({
      state: "uncertain",
      reason: "RECOVERY_REQUIRED",
      budget_review_required: true,
      budget_spent_cents: null,
    });
    expect(await intentsOf([callU])).toEqual([
      { effect_key: callU, state: "unknown", observed_cost_cents: null },
    ]);
    await stop();

    const line = (call: string, runId: string, fields = {}, usage = {}) =>
      JSON.stringify({
        id: randomUUID(),
        attemptId: runId,
        requestKey: call,
        fingerprint: "f".repeat(64),
        status: "completed",
        reservedMicros: 250000,
        goUsage: { ...goUsage, ...usage },
        ...fields,
      });
    const actorEmail = fixture.identities.a.email;
    const reconcile = (input = {}, against = config) =>
      reconcileGoCall(pool, against, {
        runId: u.runId,
        callId: callU,
        line: line(callU, u.runId),
        actorEmail,
        ...input,
      });
    const snapshot = async () => ({
      intents: await intentsOf([callW, callU]),
      runs: [await lab.run(w.runId), await lab.run(u.runId)],
      events: (
        await pool.query(
          "SELECT count(*)::int AS n FROM outbox_events WHERE type='workflow.run_budget_reconciled'",
        )
      ).rows[0].n,
    });
    const before = await snapshot();
    const elsewhere = parseGoPilotConfig({ ...config, projectIds: [randomUUID()] });
    for (const [label, input, against] of [
      ["another run's id", { runId: w.runId }, config],
      [
        "an intent not unknown",
        { runId: w.runId, callId: callW, line: line(callW, w.runId) },
        config,
      ],
      [
        "billing other than go",
        { line: line(callU, u.runId, {}, { billingSource: "go-plus" }) },
        config,
      ],
      ["a cost above zero", { line: line(callU, u.runId, {}, { costUsd: 0.01 }) }, config],
      ["another call's line", { line: line(randomUUID(), u.runId) }, config],
      ["another attempt's line", { line: line(callU, w.runId) }, config],
      [
        "a call the Mac also holds unknown",
        { line: line(callU, u.runId, { status: "interrupted" }) },
        config,
      ],
      // The Mac ledger reserves EUR 0.25 a call (GO_PILOT_CALL_CENTS): any other line is not its.
      [
        "a reservation other than EUR 0.25",
        { line: line(callU, u.runId, { reservedMicros: 125000 }) },
        config,
      ],
      ["an E9 project outside the config", {}, elsewhere],
    ] as const)
      await expect(reconcile(input, against), `BR-RECON-01 ${label}`).rejects.toThrow(
        /^[A-Z0-9_]+: /,
      );
    expect(await snapshot(), "BR-RECON-01 a refusal changed something").toEqual(before);

    const evidence = line(callU, u.runId);
    const done = await reconcile({ line: evidence });
    expect(done).toMatchObject({ status: "observed", runId: u.runId, callId: callU, costCents: 0 });
    expect(await intentsOf([callU])).toEqual([
      { effect_key: callU, state: "observed", observed_cost_cents: 0 },
    ]);
    // The Go target is free again, and the run's money is settled at zero.
    const target = await pool.query(
      `SELECT count(*)::int AS n FROM workflow_effect_intents WHERE state IN ('sending','unknown')
         AND target_hash=(SELECT target_hash FROM workflow_effect_intents WHERE effect_key=$1)`,
      [callU],
    );
    expect(target.rows[0].n, "BR-RECON-01 the Go target is still held").toBe(0);
    expect(await lab.run(u.runId)).toMatchObject({ state: "uncertain", budget_spent_cents: 0 });
    const audit = await pool.query(
      "SELECT actor_user_id, payload FROM outbox_events WHERE type='workflow.run_budget_reconciled' AND payload->>'callId'=$1",
      [callU],
    );
    expect(audit.rows).toEqual([
      {
        actor_user_id: fixture.identities.a.id,
        payload: expect.objectContaining({
          runId: u.runId,
          callId: callU,
          evidenceSha256: createHash("sha256").update(evidence).digest("hex"),
          // The ledger entry itself, as the Mac's budget.json names it.
          ledgerId: JSON.parse(evidence).id,
          ledgerFingerprint: "f".repeat(64),
        }),
      },
    ]);
    // A replay finds the call settled and changes nothing.
    const settled = await snapshot();
    await expect(reconcile({ line: evidence }), "BR-RECON-01 a replay").rejects.toThrow(
      /^NOT_UNKNOWN: /,
    );
    expect(await snapshot()).toEqual(settled);
  } finally {
    await lab.cleanup();
  }
}, 60000);

it("BR-RECON-02 after go-reconcile, the budget owner records the settled cost: a full EUR 4.50 run then runs again", async () => {
  const { reconcileGoCall, provisionGoBridge } = await import("../../apps/api/dist/go-bridge.js");
  const lab = await bridgeLab();
  try {
    const projectId = await lab.project("opencode", 4_500_000);
    const { socketPath, config } = await lab.serve("e4-go-pilot", [projectId]);
    // A run that reserves the whole EUR 4.50 account cap is cut after its first grant.
    const callU = randomUUID();
    const u = await lab.admit(socketPath, projectId, 4.5);
    expect(await u.driver.authorize(callU)).toBeUndefined();
    u.driver.socket.destroy();
    await observed(u.runId, ["completed", "failed", "uncertain"]);
    expect(await lab.run(u.runId)).toMatchObject({
      state: "uncertain",
      budget_review_required: true,
      budget_spent_cents: null,
    });
    const {
      rows: [intent],
    } = await pool.query("SELECT id FROM workflow_effect_intents WHERE effect_key=$1", [callU]);
    const position = async () =>
      (
        await pool.query(
          "SELECT committed_cents::int AS committed, open_breach FROM workflow_run_budget_position($1)",
          [u.runId],
        )
      ).rows[0];
    expect(await position()).toEqual({ committed: 450, open_breach: true });

    // The budget owner: an independent manager with the organisation's grant (0041).
    const c = fixture.identities.c;
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.manage_workflow')", [
      projectId,
      c.id,
    ]);
    await pool.query(
      "UPDATE organization_memberships SET can_reconcile_budget=true WHERE organization_id=$1 AND user_id=$2",
      [lab.organizationId, c.id],
    );
    const owner = await login("c");
    const line = JSON.stringify({
      id: randomUUID(),
      attemptId: u.runId,
      requestKey: callU,
      fingerprint: "f".repeat(64),
      status: "completed",
      reservedMicros: 250000,
      goUsage,
    });
    const digest = createHash("sha256").update(line).digest("hex");
    const evidenceRef = `go-reconcile:${intent.id}`;

    // While the call is unknown, no observed cost is recorded, even beside a go-reconcile audit
    // event (written here by hand) and straight into the table the insert trigger guards.
    const forged = await pool.query(
      `INSERT INTO outbox_events(id,event_key,project_id,actor_user_id,type,payload)
       VALUES(gen_random_uuid(),$1,$2,$3,'workflow.run_budget_reconciled',$4) RETURNING id`,
      [
        `workflow.run_budget_reconciled:${intent.id}`,
        projectId,
        fixture.identities.a.id,
        JSON.stringify({
          runId: u.runId,
          callId: callU,
          intentId: intent.id,
          evidenceSha256: digest,
        }),
      ],
    );
    const {
      rows: [session],
    } = await pool.query(
      `SELECT s.id, v.generation::text AS generation FROM session s
       JOIN workflow_authority_versions v ON v.user_id=s.user_id AND v.project_id=$2
       WHERE s.user_id=$1 AND s.expires_at>clock_timestamp() ORDER BY s.expires_at DESC LIMIT 1`,
      [c.id, projectId],
    );
    await expect(
      pool.query(
        `INSERT INTO workflow_run_budget_reconciliations(id,project_id,request_id,run_id,
           budget_binding_id,kind,amount_cents,evidence_sha256,evidence_ref,position_hash,
           reconciler_id,reconciler_session_id,reconciler_generation,request_key,fingerprint)
         SELECT gen_random_uuid(),$2,run.request_id,run.id,run.budget_binding_id,'observed_cost',0,
           $3,$4,$5,$6,$7,$8,gen_random_uuid(),$5 FROM workflow_runs run WHERE run.id=$1`,
        [
          u.runId,
          projectId,
          digest,
          evidenceRef,
          "a".repeat(64),
          c.id,
          session.id,
          session.generation,
        ],
      ),
      "BR-RECON-02 an observed cost while the call is unknown",
    ).rejects.toThrow(/settled effects/);
    await pool.query("DELETE FROM outbox_events WHERE id=$1", [forged.rows[0].id]);

    // go-reconcile settles the call at zero; the run's review still freezes the caps.
    expect(
      await reconcileGoCall(pool, config, {
        runId: u.runId,
        callId: callU,
        line,
        actorEmail: fixture.identities.a.email,
      }),
    ).toMatchObject({ status: "observed", costCents: 0, evidenceSha256: digest });
    expect(await position()).toEqual({ committed: 0, open_breach: true });
    const frozen = await lab.request(projectId, 4.5);
    const refused = await call(frozen.a, "POST", `${frozen.R}/tasks/pilot/runs`, frozen.admitBody);
    expect(refused.status, "BR-RECON-02 admitted while frozen").toBe(409);
    expect((await refused.json()).error.code).toBe("BUDGET_EXHAUSTED");
    // Its plan holds an admission mandate: once unfrozen, the scheduler would admit it.
    const cancelled = await call(frozen.a, "POST", `${frozen.R}/cancel`, {
      requestKey: randomUUID(),
      expectedVersion: (
        await pool.query("SELECT version FROM workflow_requests WHERE id=$1", [frozen.r.id])
      ).rows[0].version,
    });
    expect(cancelled.status, "BR-RECON-02 the frozen request stays open").toBe(200);

    const path = `${u.x.R}/runs/${u.runId}/budget-reconciliations`;
    const record = async (fields: Record<string, unknown>) => {
      const view = await (await call(owner, "GET", path)).json();
      return call(owner, "POST", path, {
        kind: "observed_cost",
        requestKey: randomUUID(),
        expectedPositionHash: view.position.positionHash,
        amountCents: 0,
        evidenceSha256: digest,
        evidenceRef,
        ...fields,
      });
    };
    // The evidence must be go-reconcile's own event and digest, and the amount the settled spend.
    for (const [label, fields] of [
      ["another digest", { evidenceSha256: "e".repeat(64) }],
      ["another event", { evidenceRef: `go-reconcile:${randomUUID()}` }],
      ["a free-text reference", { evidenceRef: "the Mac ledger" }],
    ] as const) {
      const response = await record(fields);
      expect(response.status, `BR-RECON-02 ${label}`).toBe(409);
      expect((await response.json()).error.code).toBe("REQUEST_CONFLICT");
    }
    const recorded = await record({});
    const body = await recorded.json();
    expect(recorded.status, `BR-RECON-02 ${body.error?.code}`).toBe(201);
    expect(body.reconciliation).toMatchObject({ kind: "observed_cost", amountCents: 0 });
    // The cap is untouched: nothing of the reservation stays committed.
    expect(await position()).toEqual({ committed: 0, open_breach: false });

    // The next run reserves the whole EUR 4.50 again, and completes.
    const next = await lab.admit(socketPath, projectId, 4.5);
    const callN = randomUUID();
    expect(await next.driver.authorize(callN)).toBeUndefined();
    await next.driver.outcome(callN, "settled", goUsage);
    next.driver.finish(next.runId, "crewmunk-go-pilot-receipt-v1", ["settled"]);
    await observed(next.runId, ["completed", "failed", "uncertain"]);
    expect(await lab.run(next.runId)).toMatchObject({ state: "completed", reason: null });
    await stop();

    // Contract §2.9: with Go money on record, go-provision makes no new account cap to escape it.
    const fresh = randomUUID();
    await pool.query(
      "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'D65 bridge, unbound')",
      [fresh, lab.organizationId],
    );
    await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
      fresh,
      fixture.identities.a.id,
    ]);
    const caps = async () =>
      (await pool.query("SELECT count(*)::int AS n FROM workflow_budget_caps")).rows[0].n;
    const before = await caps();
    const client = await pool.connect();
    const provision = (projectIds = [fresh]) =>
      provisionGoBridge(client, {
        ownerEmail: fixture.identities.a.email,
        projectIds,
        gitBaseSha: "b".repeat(40),
        envelopeCalls: 3,
        profiles: [
          {
            mode: "e4-go-pilot",
            profileSha256: lab.profiles["e4-go-pilot"],
            model: lab.model,
            receiptRef: "evidence/d65/RESULT.json",
          },
        ],
      });
    try {
      await expect(provision(), "BR-RECON-02 a second Go account cap").rejects.toThrow(
        /^ACCOUNT_CAP_LOCKED: /,
      );
      expect(await caps(), "BR-RECON-02 a refusal made a cap").toBe(before);
      // Nor does it adopt one that budget-binding made first: it carries none of the Go liability.
      const [projectCap, otherCap] = [randomUUID(), randomUUID()];
      await setExecutionDrain(pool, true);
      try {
        await pool.query(
          `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
           VALUES ($1,'project',$2,4500000),($3,'account',gen_random_uuid(),4500000)`,
          [projectCap, fresh, otherCap],
        );
        await pool.query(
          `INSERT INTO workflow_budget_bindings(id,project_id,project_cap_id,account_cap_id)
           VALUES (gen_random_uuid(),$1,$2,$3)`,
          [fresh, projectCap, otherCap],
        );
      } finally {
        await setExecutionDrain(pool, false);
      }
      await expect(provision(), "BR-RECON-02 adopted a fresh account cap").rejects.toThrow(
        /^ACCOUNT_CAP_LOCKED: /,
      );
      // In the full suite BR-ENV-01 and BR-RECON-01 leave Go runs on other caps, so every
      // provision above is refused whatever the cap comparison does. Filtered alone (the fault
      // control d65-go-cap), this test's runs are the only Go runs: the refusals then hang on the
      // comparison, and the Go cap itself is accepted.
      const goCaps = await pool.query<{ id: string }>(
        `SELECT DISTINCT b.account_cap_id AS id FROM workflow_runs r
         JOIN workflow_budget_bindings b ON b.id=r.budget_binding_id
         WHERE r.execution_mode IN ('e4-go-pilot','pi-go-qualification')`,
      );
      if (goCaps.rowCount === 1) {
        const accountCapId = goCaps.rows[0]?.id;
        expect(await provision([projectId]), "BR-RECON-02 the Go-bound project alone").toEqual({
          status: "unchanged",
          accountCapId,
        });
        const added = randomUUID();
        await pool.query(
          "INSERT INTO projects(id,organization_id,name) VALUES($1,$2,'D65 bridge, added')",
          [added, lab.organizationId],
        );
        await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", [
          added,
          fixture.identities.a.id,
        ]);
        expect(await provision([projectId, added]), "BR-RECON-02 a project added").toEqual({
          status: "provisioned",
          accountCapId,
        });
        const bound = await pool.query(
          "SELECT account_cap_id FROM workflow_budget_bindings WHERE project_id=$1 AND revoked_at IS NULL",
          [added],
        );
        expect(bound.rows, "BR-RECON-02 the added project's cap").toEqual([
          { account_cap_id: accountCapId },
        ]);
      }
    } finally {
      client.release();
    }
  } finally {
    await lab.cleanup();
  }
}, 60000);

// B2: what go-provision gives a Pi project (EUR 2.50 cap, Pi allowed) under the config it writes.
it("BR-PROV-03 go-provision's config serves Pi on a Pi project's EUR 2.50 cap; a Pi task on a EUR 4.50 E9 project is refused", async () => {
  const { provisionedPilotConfig } = await import("../../apps/api/dist/go-bridge.js");
  const lab = await bridgeLab();
  try {
    const piProject = await lab.project("opencode", 2_500_000);
    const openCodeProject = await lab.project("opencode", 4_500_000);
    // go-provision allows Pi on the Pi project; the owner allows it in Settings on the other.
    await pool.query(
      "UPDATE projects SET harness_allowed='{opencode,pi}' WHERE id=ANY($1::uuid[])",
      [[piProject, openCodeProject]],
    );
    const profile = (mode: keyof typeof lab.profiles) => ({
      mode,
      profileSha256: lab.profiles[mode],
      model: lab.model,
      receiptRef: "evidence/d65/RESULT.json",
    });
    // The envelope counts every Go call of the suite: not this test's subject.
    const { envelopeCalls: _counted, ...provisioned } = provisionedPilotConfig(
      {
        ownerEmail: fixture.identities.a.email,
        projectIds: [piProject, openCodeProject],
        piProjectIds: [piProject],
        gitBaseSha: "b".repeat(40),
        envelopeCalls: 72,
        profiles: [profile("e4-go-pilot"), profile("pi-go-qualification")],
      },
      lab.accountCap,
    );
    const { socketPath } = await lab.serve("e4-go-pilot", provisioned.projectIds, provisioned);

    // A Pi task over the Pi project cap's whole EUR 2.50 is admitted on the Pi profile.
    const pi = await lab.admit(socketPath, piProject, 2.5, "pi");
    const callId = randomUUID();
    expect(await pi.driver.authorize(callId)).toBeUndefined();
    await pi.driver.outcome(callId, "settled", goUsage);
    pi.driver.finish(pi.runId, "crewmunk-pi-go-receipt-v1", ["settled"]);
    await observed(pi.runId, ["completed", "failed", "uncertain"]);
    expect(
      (
        await pool.query(
          `SELECT state, execution_mode, execution_profile_sha256 AS profile,
             budget_reserved_cents AS reserved FROM workflow_runs WHERE id=$1`,
          [pi.runId],
        )
      ).rows[0],
      "BR-PROV-03 the Pi run",
    ).toEqual({
      state: "completed",
      execution_mode: "pi-go-qualification",
      profile: lab.profiles["pi-go-qualification"],
      reserved: 250,
    });

    // The same Pi task on the EUR 4.50 project: refused at admission, nothing reserved or run.
    const x = await lab.request(openCodeProject, 2.5, "pi");
    const refused = await call(x.a, "POST", `${x.R}/tasks/pilot/runs`, x.admitBody);
    expect((await refused.json()).error?.code, "BR-PROV-03 a Pi run on a EUR 4.50 project").toBe(
      "COST_UNKNOWN",
    );
    const { rows } = await pool.query("SELECT id FROM workflow_runs WHERE request_id=$1", [x.r.id]);
    expect(rows, "BR-PROV-03 the refused admission left a run").toEqual([]);
  } finally {
    await lab.cleanup();
  }
}, 60000);

it("BRIDGE-RB-01 a pilot run still queued after the rollback is refused, never simulated", async () => {
  const lab = await bridgeLab();
  try {
    const projectId = await lab.project("opencode", 4_500_000);
    await lab.serve("e4-go-pilot", [projectId]);
    const x = await lab.request(projectId, 4.5);
    // The job waits, as a run admitted just before the operator switched the mode back.
    await pool.query(`
      CREATE FUNCTION d65_qa_defer_job() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        NEW.start_after := clock_timestamp() + interval '1 hour';
        RETURN NEW;
      END $$;
      CREATE TRIGGER d65_qa_defer_job BEFORE INSERT ON crewmunk_e3_jobs.job
        FOR EACH ROW EXECUTE FUNCTION d65_qa_defer_job();
    `);
    let runId: string;
    try {
      const admitted = await call(x.a, "POST", `${x.R}/tasks/pilot/runs`, x.admitBody);
      expect(admitted.status).toBe(202);
      runId = (await admitted.json()).run.id;
    } finally {
      await pool.query(`
        DROP TRIGGER d65_qa_defer_job ON crewmunk_e3_jobs.job;
        DROP FUNCTION d65_qa_defer_job();
      `);
    }
    await stop();
    // Rollback: the instance serves the deterministic profile again; its worker gets the job.
    const execute = vi.fn(async () => ({ text: "Résultat synthétique BRIDGE-RB-01" }));
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run: execute });
    await makeEligible(runId);
    await observed(runId, ["failed", "simulated", "uncertain", "completed"]);
    expect(await lab.run(runId), "BRIDGE-RB-01 a pilot run was simulated").toMatchObject({
      state: "failed",
      reason: "CONTEXT_CHANGED",
      started_at: null,
      local_dispatch_generation: null,
    });
    expect(execute).not.toHaveBeenCalled();
    const held = await pool.query(
      `SELECT (SELECT count(*)::int FROM workflow_reservations WHERE run_id=$1) AS reservations,
         (SELECT count(*)::int FROM workflow_effect_intents WHERE run_id=$1) AS intents`,
      [runId],
    );
    expect(held.rows[0]).toEqual({ reservations: 0, intents: 0 });
  } finally {
    await lab.cleanup();
  }
}, 60000);

it("E8-WORKER-01 refuse un exécuteur incompatible avant la remise du même job au pair compatible", async () => {
  await start();
  const request = await prepared();
  const runId = await admitDelayed(request);
  await stop();
  await makeEligible(runId);
  const queueJob = async () =>
    (
      await pool.query(
        `SELECT state,retry_count,started_on,data,start_after<=clock_timestamp() AS eligible
         FROM crewmunk_e3_jobs.job WHERE id=$1`,
        [runId],
      )
    ).rows[0];
  const queued = {
    state: "created",
    retry_count: 0,
    started_on: null,
    data: { runId },
    eligible: true,
  };
  expect(await queueJob()).toEqual(queued);
  const orphan = randomUUID();
  const store = new SnapshotStore(context.artifactRoot);
  await store.put(orphan, Buffer.from("Témoin E8-WORKER-01 hors registre SQL"));

  const execute = vi.fn(async () => ({ text: "Résultat synthétique E8-WORKER-01" }));
  const protocol = { version: 1, capability: "local-simulation", envelope: "e3-plan-v1" };
  const incompatible = [
    { protocol: { ...protocol, version: 2 }, run: execute },
    { protocol: { ...protocol, capability: "unknown" }, run: execute },
    { protocol: { ...protocol, envelope: "unknown" }, run: execute },
    { run: execute },
    { protocol },
  ];
  for (const executor of incompatible) {
    // JavaScript callers can inject an invalid executor despite the TypeScript types.
    const failure = await Reflect.apply(start, null, [executor]).then(
      () => undefined,
      (error: unknown) => error,
    );
    // If an incompatible executor starts, free only this admission's slot for the remaining tests.
    if (failure === undefined) {
      const cancelled = await call(request.a, "POST", `${request.R}/runs/${runId}/cancel`, {
        requestKey: randomUUID(),
      });
      expect(cancelled.status).toBe(200);
    }
    await stop();
    expect(failure).toMatchObject({ message: "Protocole de recette E3 incompatible." });
    expect(await queueJob()).toEqual(queued);
    expect(await store.ownedIds()).toContain(orphan);
    expect(execute).not.toHaveBeenCalled();
  }
  const pending = await pool.query("SELECT state,started_at FROM workflow_runs WHERE id=$1", [
    runId,
  ]);
  expect(pending.rows).toEqual([{ state: "queued", started_at: null }]);

  const compatible = { protocol, run: execute };
  await start(compatible);
  expect(await store.ownedIds()).not.toContain(orphan);
  await observed(runId, ["simulated"]);
  await expect.poll(queueJob, { timeout: 8000, interval: 100 }).toMatchObject({
    state: "completed",
    retry_count: 0,
    data: { runId },
  });
  expect((await queueJob()).started_on).toBeInstanceOf(Date);
  expect(execute).toHaveBeenCalledTimes(1);
  const result = await call(request.a, "GET", `${request.R}/runs/${runId}`);
  expect(result.status).toBe(200);
  expect((await result.json()).run).toMatchObject({
    id: runId,
    state: "simulated",
    receipt: { kind: "simulated", externalCalls: 0 },
  });
});

it("E7-STOCKAGE-02 refuse une admission E3 et conserve rejeu, annulation et lecture", async () => {
  const gate = held();
  await start(gate.executor);
  const x = await prepared();
  const suffix = `${x.R}/tasks/local/runs`;
  const unavailable = new WorkshopError("STORAGE_UNAVAILABLE");
  const probe = vi
    .spyOn(SnapshotStore.prototype, "assertWritable")
    .mockRejectedValueOnce(unavailable);
  try {
    const denied = await call(x.a, "POST", suffix, x.admitBody);
    expect(denied.status).toBe(503);
    expect((await denied.json()).error.code).toBe("STORAGE_UNAVAILABLE");
    const admitted = await call(x.a, "POST", suffix, x.admitBody);
    expect(admitted.status).toBe(202);
    const { run } = await admitted.json();
    await gate.started;

    probe.mockRejectedValue(unavailable);
    const replay = await call(x.a, "POST", suffix, x.admitBody);
    expect(replay.status).toBe(200);
    expect((await replay.json()).run.id).toBe(run.id);
    const cancelled = await call(x.a, "POST", `${x.R}/runs/${run.id}/cancel`, {
      requestKey: randomUUID(),
    });
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).run.state).toBe("cancelled");
    const read = await call(x.a, "GET", `${x.R}/runs/${run.id}`);
    expect(read.status).toBe(200);
    expect((await read.json()).run.state).toBe("cancelled");
    expect(probe).toHaveBeenCalledTimes(2);
  } finally {
    probe.mockRestore();
    gate.release();
  }
});

it("E7-ORPHELIN-01 isole les baux expirés sans rejouer ni fermer un job actif", async () => {
  const gate = held();
  const runExecutor = vi.fn(gate.executor.run);
  await start({ ...gate.executor, run: runExecutor });
  const live = await prepared();
  const missing = await prepared();
  const missingId = randomUUID();
  const admissionPath = `${live.R}/tasks/local/runs`;
  const readRun = async (request: typeof live, id: string) => {
    const response = await call(request.a, "GET", `${request.R}/runs/${id}`);
    expect(response.status).toBe(200);
    return (await response.json()).run;
  };

  try {
    const admitted = await call(live.a, "POST", admissionPath, live.admitBody);
    expect(admitted.status).toBe(202);
    const { run } = await admitted.json();
    await gate.started;

    // A second admission lost its queue job while its lease was still valid.
    await pool.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,
         admitted_session_id,request_key,fingerprint,basis_hash,admitted_generation,lease_until)
       SELECT $2,$3,$4,task_key,actor_id,admitted_session_id,$5,fingerprint,$6,
         admitted_generation,clock_timestamp()+interval '30 seconds'
       FROM workflow_runs WHERE id=$1`,
      [
        run.id,
        missingId,
        missing.r.id,
        missing.admitBody.planRevision,
        missing.admitBody.requestKey,
        missing.admitBody.basisHash,
      ],
    );
    expect(await readRun(missing, missingId)).toMatchObject({ state: "queued" });
    expect(
      (
        await pool.query(
          "SELECT lease_until>clock_timestamp() active FROM workflow_runs WHERE id=$1",
          [missingId],
        )
      ).rows[0]?.active,
    ).toBe(true);
    await pool.query(
      "UPDATE workflow_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=ANY($1::uuid[])",
      [[run.id, missingId]],
    );
    await observed(missingId, ["uncertain"]);
    const recovered = await readRun(missing, missingId);
    expect(recovered).toMatchObject({
      state: "uncertain",
      reason: "RECOVERY_REQUIRED",
      receipt: null,
    });
    expect(await readRun(live, run.id)).toMatchObject({ state: "running" });
    expect(
      (await pool.query("SELECT state FROM crewmunk_e3_jobs.job WHERE id=$1", [run.id])).rows[0]
        ?.state,
    ).toBe("active");

    // pg-boss can reach a terminal state before the old business lease is reconciled.
    await pool.query(
      "UPDATE crewmunk_e3_jobs.job SET state='completed',completed_on=clock_timestamp() WHERE id=$1",
      [run.id],
    );
    await observed(run.id, ["uncertain"]);
    const replay = await call(live.a, "POST", admissionPath, live.admitBody);
    expect(replay.status).toBe(200);
    expect((await replay.json()).run).toMatchObject({
      id: run.id,
      state: "uncertain",
      reason: "RECOVERY_REQUIRED",
      receipt: null,
    });
    expect(await readRun(missing, missingId)).toEqual(recovered);
    expect(runExecutor).toHaveBeenCalledTimes(1);
    expect(
      (await pool.query("SELECT 1 FROM workflow_reservations WHERE run_id=$1", [run.id])).rowCount,
    ).toBe(1);
    expect(
      (
        await pool.query("SELECT 1 FROM outbox_events WHERE event_key=ANY($1::text[])", [
          [run.id, missingId].map((id) => `workflow.run_terminal:${id}`),
        ])
      ).rowCount,
    ).toBe(2);
    gate.release();
    await vi.waitFor(async () => {
      const stop = (
        await pool.query(
          `SELECT local_stopped_at,
                  EXISTS (SELECT FROM workflow_reservations WHERE run_id=$1) AS reserved
           FROM workflow_runs WHERE id=$1`,
          [run.id],
        )
      ).rows[0];
      expect(stop.local_stopped_at).toBeInstanceOf(Date);
      expect(stop.reserved).toBe(false);
    });
  } finally {
    gate.release();
  }
});

it.skipIf(process.env.CREWMUNK_E4_REAL_LEASE_EXPIRY !== "1")(
  "E4-BAIL-REEL-01 écarte le résultat tardif après expiration naturelle des deux baux",
  async () => {
    const gate = held();
    const runExecutor = vi.fn(gate.executor.run);
    await start({ ...gate.executor, run: runExecutor });
    const request = await prepared();
    const admission = `${request.R}/tasks/local/runs`;
    const admitted = await call(request.a, "POST", admission, request.admitBody);
    expect(admitted.status).toBe(202);
    const { run } = await admitted.json();
    const readLease = async () =>
      (
        await pool.query(
          `SELECT r.state, r.lease_generation, j.state AS job_state, j.expire_seconds,
             floor(extract(epoch FROM clock_timestamp() - r.started_at) * 1000)::int AS elapsed_ms,
             r.lease_until <= clock_timestamp() AS run_expired,
             reservation.lease_until <= clock_timestamp() AS reservation_expired,
             j.started_on + j.expire_seconds * interval '1 second' <= clock_timestamp() AS job_expired
           FROM workflow_runs r JOIN crewmunk_e3_jobs.job j ON j.id=r.id
           LEFT JOIN workflow_reservations reservation ON reservation.run_id=r.id
           WHERE r.id=$1`,
          [run.id],
        )
      ).rows[0];
    try {
      await gate.started;
      const running = await readLease();
      expect(running).toMatchObject({
        state: "running",
        job_state: "active",
        expire_seconds: 30,
        run_expired: false,
        reservation_expired: false,
        job_expired: false,
      });

      await expect.poll(readLease, { timeout: 38_000, interval: 200 }).toMatchObject({
        state: "running",
        lease_generation: running.lease_generation,
        job_state: "retry",
        run_expired: true,
        reservation_expired: true,
        job_expired: true,
      });

      const expired = await readLease();
      expect(expired.elapsed_ms).toBeGreaterThanOrEqual(30_000);
      gate.release();
      await observed(run.id, ["uncertain"]);
      await expect
        .poll(
          async () =>
            (await pool.query("SELECT state FROM crewmunk_e3_jobs.job WHERE id=$1", [run.id]))
              .rows[0]?.state,
          { timeout: 8000, interval: 100 },
        )
        .toBe("completed");

      const readback = await call(request.a, "GET", `${request.R}/runs/${run.id}`);
      expect(readback.status).toBe(200);
      const terminal = (await readback.json()).run;
      expect(terminal).toMatchObject({
        id: run.id,
        state: "uncertain",
        reason: "LEASE_LOST",
        receipt: null,
      });
      const replay = await call(request.a, "POST", admission, request.admitBody);
      expect(replay.status).toBe(200);
      expect((await replay.json()).run).toEqual(terminal);
      expect(runExecutor).toHaveBeenCalledTimes(1);
      const durable = (
        await pool.query(
          `SELECT lease_owner, lease_until, lease_generation,
               (SELECT count(*)::int FROM workflow_reservations WHERE run_id=r.id) AS reservations,
               (SELECT count(*)::int FROM outbox_events
                 WHERE event_key='workflow.run_terminal:' || r.id::text) AS terminal_events
             FROM workflow_runs r WHERE id=$1`,
          [run.id],
        )
      ).rows[0];
      expect(durable).toEqual({
        lease_owner: null,
        lease_until: null,
        lease_generation: String(BigInt(running.lease_generation) + 1n),
        reservations: 0,
        terminal_events: 1,
      });
      await writeFile(
        path.join(context.stateRoot, "e4-bail-reel-result.json"),
        JSON.stringify({
          elapsedSqlMs: expired.elapsed_ms,
          leaseSeconds: running.expire_seconds,
          runExpired: expired.run_expired,
          reservationExpired: expired.reservation_expired,
          jobExpired: expired.job_expired,
          jobBefore: running.job_state,
          jobExpiredState: expired.job_state,
          jobAfter: "completed",
          runAfter: terminal.state,
          reason: terminal.reason,
          receipt: terminal.receipt,
          executorCalls: runExecutor.mock.calls.length,
          reservationsAfter: durable.reservations,
          terminalEvents: durable.terminal_events,
          replayed: true,
        }),
        { mode: 0o600, flag: "wx" },
      );
    } finally {
      gate.release();
    }
  },
  55_000,
);

it("E8-DRAIN-00 annule la fermeture si le verrou d’admission ne se libère pas", async () => {
  const admission = await pool.connect();
  try {
    await admission.query("BEGIN");
    await admission.query("SELECT singleton FROM execution_maintenance WHERE singleton FOR SHARE");
    await expect(setExecutionDrain(pool, true)).rejects.toMatchObject({ code: "55P03" });
  } finally {
    await admission.query("ROLLBACK").finally(() => admission.release(true));
  }
  expect((await readExecutionDrain(pool)).state).toBe("open");
});
it("E8-DRAIN-01 attend le COMMIT en cours et l’acquittement de la file avant la maintenance", async () => {
  const gate = held();
  await start(gate.executor);
  const first = await prepared();
  const second = await prepared();
  const blocker = await pool.connect();
  const { pool: operator } = createDatabase(context.databaseUrl);
  let operatorClosed = false;
  let admission: Promise<Response> | undefined;
  let draining: Promise<void> | undefined;
  let triggersInstalled = false;
  const admissionLock = 886721;
  const acknowledgementLock = 886722;
  const blockedBy = async (pid: number, query: string) =>
    (
      await pool.query(
        "SELECT pid FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)) AND query LIKE $2",
        [pid, query],
      )
    ).rows[0]?.pid;
  try {
    const blockerPid = (await blocker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    await blocker.query("SELECT pg_advisory_lock($1), pg_advisory_lock($2)", [
      admissionLock,
      acknowledgementLock,
    ]);
    await pool.query(`
      CREATE FUNCTION e8_qa_precommit() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.type='workflow.run_admitted' THEN
          PERFORM pg_advisory_xact_lock(${admissionLock});
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER e8_qa_precommit BEFORE INSERT ON outbox_events
        FOR EACH ROW EXECUTE FUNCTION e8_qa_precommit();
      CREATE FUNCTION e8_qa_acknowledgement() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.state='active' AND NEW.state='completed' THEN
          PERFORM pg_advisory_xact_lock(${acknowledgementLock});
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER e8_qa_acknowledgement BEFORE UPDATE ON crewmunk_e3_jobs.job
        FOR EACH ROW EXECUTE FUNCTION e8_qa_acknowledgement();
    `);
    triggersInstalled = true;
    admission = call(first.a, "POST", `${first.R}/tasks/local/runs`, first.admitBody);
    void admission.catch(() => {});
    const options = { timeout: 2500, interval: 20 };
    await expect
      .poll(() => blockedBy(blockerPid, "%INSERT INTO outbox_events%"), options)
      .toBeTypeOf("number");
    const admissionPid = await blockedBy(blockerPid, "%INSERT INTO outbox_events%");
    draining = setExecutionDrain(operator, true);
    void draining.catch(() => {});
    await expect
      .poll(() => blockedBy(admissionPid, "UPDATE execution_maintenance%"), options)
      .toBeTypeOf("number");
    expect((await readExecutionDrain(pool)).state).toBe("open");

    await blocker.query("SELECT pg_advisory_unlock($1)", [admissionLock]);
    const response = await admission;
    expect(response.status).toBe(202);
    const { run } = await response.json();
    await draining;
    await operator.end();
    operatorClosed = true;
    await gate.started;
    expect(await readExecutionDrain(pool)).toEqual({
      state: "draining",
      pending: {
        workshop: false,
        workflow: true,
        prAnalyses: false,
        reservations: true,
        queue: true,
        githubPublications: false,
        pilotOperations: false,
      },
      orphanedWorkflow: false,
    });

    async function expectRefusal() {
      const refused = await call(
        second.a,
        "POST",
        `${second.R}/tasks/local/runs`,
        second.admitBody,
      );
      expect(refused.status).toBe(503);
      expect((await refused.json()).error.code).toBe("MAINTENANCE_DRAINING");
      expect(
        (await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [second.r.id]))
          .rowCount,
      ).toBe(0);
    }
    await expectRefusal();
    expect(
      (await call(first.a, "POST", `${first.R}/tasks/local/runs`, first.admitBody)).status,
    ).toBe(200);
    expect((await call(first.a, "GET", `${first.R}/runs/${run.id}`)).status).toBe(200);

    gate.release();
    await observed(run.id, ["simulated"]);
    await expect
      .poll(async () => {
        const status = await readExecutionDrain(pool);
        return status.pending;
      }, options)
      .toEqual({
        workshop: false,
        workflow: false,
        prAnalyses: false,
        reservations: false,
        queue: true,
        githubPublications: false,
        pilotOperations: false,
      });
    expect((await readExecutionDrain(pool)).state).toBe("draining");
    await blocker.query("SELECT pg_advisory_unlock($1)", [acknowledgementLock]);
    await expect.poll(async () => (await readExecutionDrain(pool)).state, options).toBe("drained");
    expect(
      (await pool.query("SELECT state FROM crewmunk_e3_jobs.job WHERE id=$1", [run.id])).rows[0]
        ?.state,
    ).toBe("completed");

    const orphanId = randomUUID();
    const insert = await pool.query(
      `INSERT INTO workflow_runs(id,request_id,plan_revision,task_key,actor_id,
         admitted_session_id,request_key,fingerprint,basis_hash,admitted_generation,lease_until)
       SELECT $2,request_id,plan_revision,task_key,actor_id,
         admitted_session_id,$3,fingerprint,basis_hash,admitted_generation,
         clock_timestamp()+interval '30 seconds'
       FROM workflow_runs WHERE id=$1`,
      [run.id, orphanId, randomUUID()],
    );
    expect(insert.rowCount).toBe(1);
    try {
      expect(await readExecutionDrain(pool)).toEqual({
        state: "draining",
        pending: {
          workshop: false,
          workflow: true,
          prAnalyses: false,
          reservations: false,
          queue: false,
          githubPublications: false,
          pilotOperations: false,
        },
        orphanedWorkflow: true,
      });
    } finally {
      await pool.query("DELETE FROM workflow_runs WHERE id=$1", [orphanId]);
    }
    expect((await readExecutionDrain(pool)).orphanedWorkflow).toBe(false);

    await app?.close();
    await start();
    await expectRefusal();
    await setExecutionDrain(pool, false);
    expect((await readExecutionDrain(pool)).state).toBe("open");
    const resumed = await call(second.a, "POST", `${second.R}/tasks/local/runs`, second.admitBody);
    expect(resumed.status).toBe(202);
    await observed((await resumed.json()).run.id, ["simulated"]);
  } finally {
    gate.release();
    try {
      await blocker.query("SELECT pg_advisory_unlock_all()");
    } finally {
      blocker.release(true);
    }
    await Promise.allSettled([admission, draining]);
    if (!operatorClosed) await operator.end();
    await setExecutionDrain(pool, false);
    if (triggersInstalled) {
      await pool.query(`
        DROP TRIGGER e8_qa_acknowledgement ON crewmunk_e3_jobs.job;
        DROP FUNCTION e8_qa_acknowledgement();
        DROP TRIGGER e8_qa_precommit ON outbox_events;
        DROP FUNCTION e8_qa_precommit();
      `);
    }
  }
});

it("E7-BUDGET-01 arbitre la dernière admission entre atelier et exécution, puis survit à une reprise", async () => {
  const project = fixture.projects.a;
  const consumed = async () => {
    const { rows } = await pool.query<{ total: number }>(
      `SELECT (
        (SELECT count(*) FROM workshop_attempts a
          JOIN workshop_conversations c ON c.id=a.conversation_id WHERE c.project_id=$1) +
        (SELECT count(*) FROM workflow_runs w
          JOIN workflow_requests r ON r.id=w.request_id WHERE r.project_id=$1)
      )::int AS total`,
      [project],
    );
    if (!rows[0]) throw new Error("Décompte des admissions de recette indisponible.");
    return rows[0].total;
  };
  async function chat(cookie: string, projectId: string) {
    const prefix = `/api/e2/projects/${projectId}/conversations`;
    const created = await call(cookie, "POST", prefix, {
      requestKey: randomUUID(),
      title: "Contrôle du budget simulé",
    });
    expect(created.status).toBe(201);
    const target = `${prefix}/${(await created.json()).conversation.id}`;
    const added = await call(cookie, "POST", `${target}/messages`, {
      requestKey: randomUUID(),
      expectedRevision: 1,
      text: "Texte synthétique.",
    });
    expect(added.status).toBe(201);
    const previewed = await call(cookie, "POST", `${target}/previews/inference`, {
      expectedRevision: 2,
      profileId: "local-deterministic",
      messageIds: [(await added.json()).message.id],
      attachmentIds: [],
      excerpts: [],
    });
    expect(previewed.status).toBe(201);
    const { preview } = await previewed.json();
    const confirmed = await call(cookie, "POST", `${target}/previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    expect(confirmed.status).toBe(200);
    const body = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
    return { target, send: () => call(cookie, "POST", `${target}/attempts`, body) };
  }

  const limit = (await consumed()) + 1;
  const gate = held();
  const simulation: WorkshopSimulator = {
    async run(_, signal) {
      if (!signal.aborted)
        await new Promise<void>((resolve) =>
          signal.addEventListener("abort", () => resolve(), { once: true }),
        );
      return { text: "Texte synthétique ignoré après annulation.", citations: [] };
    },
  };
  await start(gate.executor, limit, simulation);
  try {
    const x = await prepared();
    const e2 = await chat(x.a, project);
    const sendRun = () => call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
    const oldJobs = new Set(
      (await pool.query("SELECT id FROM crewmunk_e3_jobs.job")).rows.map(({ id }) => id),
    );

    const blocker = await pool.connect();
    let pending: Promise<[Response, Response]> | undefined;
    let pair: [Response, Response];
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [project]);
      pending = Promise.all([e2.send(), sendRun()]);
      await expect
        .poll(
          async () =>
            (
              await pool.query(
                `SELECT pid FROM pg_stat_activity
          WHERE datname=current_database() AND wait_event_type='Lock'
          AND query='SELECT id FROM projects WHERE id=$1 FOR UPDATE'`,
              )
            ).rowCount,
          { timeout: 4000, interval: 20 },
        )
        .toBe(2);
      await blocker.query("COMMIT");
      pair = await pending;
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await pending?.catch(() => {});
    }

    const [chatResponse, runResponse] = pair;
    expect(pair.map(({ status }) => status).sort()).toEqual([202, 409]);
    const denied = chatResponse.status === 409 ? chatResponse : runResponse;
    expect(denied.headers.get("cache-control")).toBe("no-store");
    expect(await denied.json()).toEqual({
      error: {
        code: "SIMULATION_ADMISSION_LIMIT",
        message: "Le projet a atteint sa limite d’admissions simulées.",
      },
    });
    const admittedRun = runResponse.status === 202 ? (await runResponse.json()).run : undefined;
    const admittedChat =
      chatResponse.status === 202 ? (await chatResponse.json()).attempt : undefined;
    const newJobs = (await pool.query("SELECT id FROM crewmunk_e3_jobs.job")).rows
      .map(({ id }) => id)
      .filter((id) => !oldJobs.has(id));
    expect(newJobs).toEqual(admittedRun ? [admittedRun.id] : []);
    expect(await consumed()).toBe(limit);

    const cancel = admittedRun
      ? await call(x.a, "POST", `${x.R}/runs/${admittedRun.id}/cancel`, {
          requestKey: randomUUID(),
        })
      : await call(x.a, "POST", `${e2.target}/attempts/${admittedChat.id}/cancel`, {});
    expect(cancel.status).toBe(200);
    const cancelled = await cancel.json();
    expect((cancelled.run ?? cancelled.attempt).state).toBe("cancelled");

    gate.release();
    await app?.close();
    app = undefined;
    await start(undefined, limit);
    expect((await call(x.a, "GET", x.R)).status).toBe(200);
    expect((await call(x.a, "GET", e2.target)).status).toBe(200);
    const replay = admittedRun ? await sendRun() : await e2.send();
    expect(replay.status).toBe(200);
    const seen = await replay.json();
    expect((seen.run ?? seen.attempt).id).toBe((admittedRun ?? admittedChat).id);
    expect((seen.run ?? seen.attempt).state).toBe("cancelled");

    const newChat = await chat(x.a, project);
    const newRun = await prepared();
    const refusals = await Promise.all([
      newChat.send(),
      call(newRun.a, "POST", `${newRun.R}/tasks/local/runs`, newRun.admitBody),
    ]);
    for (const response of refusals) {
      expect(response.status).toBe(409);
      expect((await response.json()).error.code).toBe("SIMULATION_ADMISSION_LIMIT");
    }

    const independent = await chat(x.b, fixture.projects.b);
    expect((await independent.send()).status).toBe(202);
    expect(await consumed()).toBe(limit);
  } finally {
    gate.release();
  }
});

it("CLOCK-STEP-01 a database clock that steps back while the executor runs still ends the run", async () => {
  // A clock stepped back after the claim: started_at is later than clock_timestamp() at the stop.
  let runId: string | undefined;
  await start({
    protocol: RECIPE_EXECUTOR_PROTOCOL,
    async run(input) {
      runId = input.runId;
      await pool.query(
        "UPDATE workflow_runs SET started_at=clock_timestamp()+interval '5 seconds' WHERE id=$1",
        [input.runId],
      );
      return { text: "Résultat synthétique public" };
    },
  });
  const x = await prepared();
  const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const { run } = await admitted.json();
  await observed(run.id, ["simulated", "failed", "uncertain"]);
  expect(runId).toBe(run.id);
  const row = (
    await pool.query(
      "SELECT state,local_stopped_at>=started_at AS ordered FROM workflow_runs WHERE id=$1",
      [run.id],
    )
  ).rows[0];
  expect(row, "CLOCK-STEP-01 the stop is never stamped before the start").toEqual({
    state: "simulated",
    ordered: true,
  });
});

it("cancel fences a held executor and preserves one durable terminal event", async () => {
  const gate = held();
  await start(gate.executor);
  const x = await prepared();
  const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const { run } = await admitted.json();
  await gate.started;
  const cancelled = await call(x.a, "POST", `${x.R}/runs/${run.id}/cancel`, {
    requestKey: randomUUID(),
  });
  expect(cancelled.status).toBe(200);
  expect((await cancelled.json()).run.state).toBe("cancelled");
  gate.release();
  await observed(run.id, ["cancelled"]);
  await app?.close();
  app = undefined;
  const row = (await pool.query("SELECT state,receipt FROM workflow_runs WHERE id=$1", [run.id]))
    .rows[0];
  expect(row.state).toBe("cancelled");
  expect(row.receipt).toBeNull();
  expect(
    (await pool.query("SELECT 1 FROM workflow_reservations WHERE run_id=$1", [run.id])).rowCount,
  ).toBe(0);
  expect(
    (
      await pool.query("SELECT 1 FROM outbox_events WHERE event_key=$1", [
        `workflow.run_terminal:${run.id}`,
      ])
    ).rowCount,
  ).toBe(1);
});

it("E4-CANCEL-COMMIT-01 ne révoque le relais qu’après le commit de l’annulation", async () => {
  const relayModule = fileURLToPath(new URL("../e4/relay.mjs", import.meta.url));
  const { createRelay } = await import(relayModule);
  const stateRoot = await mkdtemp(path.join(await realpath(tmpdir()), "crewmunk-e4-cancel-"));
  const firstFrame = `data: ${JSON.stringify({
    model: "deepseek-v4.1-flash",
    choices: [{ index: 0, delta: { content: "Témoin partiel" }, finish_reason: null }],
  })}\n\n`;
  let firstFrameReceived = false;
  let upstreamClosed = false;
  const upstreamRequests: Array<string | string[] | undefined> = [];
  const upstream = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/inference/go/openai/v1/chat/completions") {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    req.once("end", () => {
      upstreamRequests.push(req.headers["x-opencode-session"]);
      res.once("close", () => {
        upstreamClosed = true;
      });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(firstFrame);
    });
  });
  let closeRelay: (() => Promise<void>) | undefined;
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const relay = await createRelay({
      stateRoot,
      upstreamUrl: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/inference/go/openai/v1/chat/completions`,
      credential: "recipe-local-cancel-commit-only",
      priceQuote: {
        currency: "EUR",
        maxChargeMicros: 100000,
        source: "http-recipe-fixed-upper-bound",
      },
    });
    closeRelay = () => relay.close();
    await relay.listen();
    let send!: () => Promise<{ status: number; text: string; interrupted?: true }>;
    let pending: ReturnType<typeof send> | undefined;
    const abort = vi.fn<(id: string) => void>();
    const run = vi.fn<RecipeExecutor["run"]>(async ({ runId }, signal) => {
      const attempt = relay.beginAttempt({ id: runId, signal });
      signal.addEventListener("abort", () => abort(runId), { once: true });
      send = async () => {
        const response = await fetch(`${attempt.baseUrl}/chat/completions`, {
          method: "POST",
          signal: AbortSignal.timeout(8000),
          headers: {
            authorization: `Bearer ${attempt.capability}`,
            "content-type": "application/json",
            "x-crewmunk-call-id": randomUUID(),
          },
          body: JSON.stringify({
            model: "deepseek-v4.1-flash",
            messages: [{ role: "user", content: "Témoin local d’annulation" }],
            max_tokens: 64,
            stream: true,
            stream_options: { include_usage: true },
          }),
        });
        if (response.status !== 200 || !response.body)
          return { status: response.status, text: await response.text() };
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let text = "";
        try {
          for (;;) {
            const { value, done } = await reader.read();
            if (done) return { status: response.status, text: text + decoder.decode() };
            text += decoder.decode(value, { stream: true });
            if (text === firstFrame) firstFrameReceived = true;
          }
        } catch {
          return { status: response.status, text, interrupted: true as const };
        } finally {
          reader.releaseLock();
        }
      };
      pending = send();
      await pending;
      return { text: "Sortie synthétique tardive" };
    });
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
    const x = await prepared();
    const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
    expect(admitted.status).toBe(202);
    const runId = (await admitted.json()).run.id;
    await vi.waitFor(() => expect(firstFrameReceived).toBe(true), { timeout: 5000 });
    expect(upstreamRequests).toEqual([runId]);
    expect(upstreamClosed).toBe(false);

    async function durableRun() {
      return (
        await pool.query(
          `SELECT r.state,r.reason,r.receipt,r.lease_owner,r.lease_until,r.lease_generation,r.local_stopped_at,
                w.version, EXISTS (SELECT 1 FROM workflow_reservations WHERE run_id=r.id) AS reserved
         FROM workflow_runs r JOIN workflow_requests w ON w.id=r.request_id WHERE r.id=$1`,
          [runId],
        )
      ).rows[0];
    }
    async function terminalCount() {
      return (
        await pool.query("SELECT 1 FROM outbox_events WHERE event_key=$1", [
          `workflow.run_terminal:${runId}`,
        ])
      ).rowCount;
    }
    const before = await durableRun();
    const budget = () => JSON.parse(readFileSync(path.join(stateRoot, "budget.json"), "utf8"));
    const reserved = budget();
    expect(before).toMatchObject({ state: "running", reserved: true, receipt: null });
    expect(reserved).toMatchObject({
      attempts: [{ id: runId, status: "active" }],
      calls: [{ attemptId: runId, status: "reserved", goUsage: null }],
      reservedMicros: 100000,
    });
    const cancel = () =>
      call(x.a, "POST", `${x.R}/runs/${runId}/cancel`, { requestKey: randomUUID() });
    expect(runId).toMatch(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
    await pool.query(`
      CREATE FUNCTION e4_qa_cancel_commit_fault() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'Public QA cancellation commit fault'; END $$;
      CREATE CONSTRAINT TRIGGER e4_qa_cancel_commit_fault AFTER UPDATE ON workflow_runs
        DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
        WHEN (NEW.id::text = '${runId}' AND OLD.state='running' AND NEW.state='cancelled')
        EXECUTE FUNCTION e4_qa_cancel_commit_fault()
    `);
    let refused: Response;
    try {
      refused = await cancel();
    } finally {
      await pool.query(`
        DROP TRIGGER e4_qa_cancel_commit_fault ON workflow_runs;
        DROP FUNCTION e4_qa_cancel_commit_fault();
      `);
    }
    expect(refused.status).toBe(500);
    expect(
      abort,
      "Une annulation SQL annulée ne doit pas révoquer le relais.",
    ).not.toHaveBeenCalled();
    expect(upstreamClosed).toBe(false);
    expect(await durableRun()).toEqual(before);
    expect(await terminalCount()).toBe(0);
    expect(budget()).toEqual(reserved);

    const cancelled = await cancel();
    expect(cancelled.status).toBe(200);
    const committed = await cancelled.json();
    expect(committed.requestVersion).toBe(before.version + 1);
    expect(committed.run).toMatchObject({
      id: runId,
      state: "cancelled",
      receipt: null,
    });
    await expect(pending).resolves.toEqual({
      status: 200,
      text: firstFrame,
      interrupted: true,
    });
    await vi.waitFor(() => expect(upstreamClosed).toBe(true), { timeout: 3000 });
    expect((await send()).status).toBe(401);
    expect((await cancel()).status).toBe(200);
    expect(abort).toHaveBeenCalledExactlyOnceWith(runId);
    expect(run).toHaveBeenCalledTimes(1);
    expect(upstreamRequests).toEqual([runId]);
    expect(await terminalCount()).toBe(1);
    await vi.waitFor(async () => {
      const stopped = await durableRun();
      expect(stopped.local_stopped_at).toBeInstanceOf(Date);
      expect(stopped.reserved).toBe(false);
    });
    const after = await durableRun();
    expect(after).toMatchObject({
      state: "cancelled",
      reason: "CANCELLED_BY_USER",
      receipt: null,
      lease_owner: null,
      lease_until: null,
      reserved: false,
    });
    expect(BigInt(after.lease_generation)).toBe(BigInt(before.lease_generation) + 1n);
    expect(after.version).toBe(before.version + 2);
    expect(budget()).toMatchObject({
      attempts: [{ id: runId, status: "cancelled" }],
      calls: [{ attemptId: runId, status: "interrupted", goUsage: null }],
      reservedMicros: 100000,
    });
    expect(() => relay.beginAttempt({ id: randomUUID() })).toThrow("GO_USAGE_UNCONFIRMED");
  } finally {
    try {
      await stop();
    } finally {
      try {
        await closeRelay?.();
      } finally {
        if (upstream.listening) {
          const upstreamStopped = once(upstream, "close");
          upstream.close();
          upstream.closeAllConnections();
          await upstreamStopped;
        }
        await rm(stateRoot, { recursive: true, force: true });
      }
    }
  }
});

function holdClaimAcknowledgement(runId: string) {
  let releaseAck!: () => void;
  const delayedAck = new Promise<void>((resolve) => {
    releaseAck = resolve;
  });
  let claimClient: PoolClient | undefined;
  let serverCommit: string | undefined;
  let dispatchFinished = false;
  const clientPrototype = Object.getPrototypeOf(observer) as Pick<PoolClient, "query">;
  const originalQuery = clientPrototype.query;
  const query = vi.spyOn(clientPrototype, "query").mockImplementation(function (
    this: PoolClient,
    ...args: unknown[]
  ) {
    if (
      typeof args[0] === "string" &&
      args[0].startsWith("UPDATE workflow_runs SET state='running',started_at=") &&
      Array.isArray(args[1]) &&
      args[1][0] === runId
    )
      claimClient = this;
    const result = Reflect.apply(originalQuery, this, args);
    if (this !== claimClient || args[0] !== "COMMIT") return result;
    claimClient = undefined;
    // The driver executes COMMIT and receives its response before this local wait.
    return result.then(async (ack: { command: string }) => {
      serverCommit = ack.command;
      await delayedAck;
      return ack;
    });
  });
  type Execute = (id: string, retryCount: number, callback: RecipeExecutor["run"]) => Promise<void>;
  const workerPrototype = WorkflowWorker.prototype as unknown as { execute: Execute };
  const originalExecute = workerPrototype.execute;
  const execution = vi.spyOn(workerPrototype, "execute").mockImplementation(async function (
    this: WorkflowWorker,
    ...args: Parameters<Execute>
  ) {
    try {
      await Reflect.apply(originalExecute, this, args);
    } finally {
      if (args[0] === runId) dispatchFinished = true;
    }
  });
  const readRun = async () =>
    (
      await pool.query(
        `SELECT state,reason,receipt,lease_owner,lease_until,lease_generation,
                EXISTS (SELECT 1 FROM workflow_reservations WHERE run_id=$1) AS reserved
         FROM workflow_runs WHERE id=$1`,
        [runId],
      )
    ).rows[0];

  return {
    readRun,
    finished: () => dispatchFinished,
    async waitForCommit() {
      await makeEligible(runId);
      await vi.waitFor(() => expect(serverCommit).toBe("COMMIT"), { timeout: 5000 });
      const running = await readRun();
      expect(running).toMatchObject({ state: "running", reserved: true, receipt: null });
      expect(running.lease_owner).toBeTypeOf("string");
      expect(running.lease_until).toBeInstanceOf(Date);
      expect(dispatchFinished).toBe(false);
      return running;
    },
    resume: releaseAck,
    async waitForDispatch() {
      await vi.waitFor(() => expect(dispatchFinished).toBe(true), { timeout: 5000 });
    },
    close() {
      releaseAck();
      execution.mockRestore();
      query.mockRestore();
    },
  };
}

it("E4-CANCEL-DISPATCH-01 ne démarre pas un run annulé avant l’acquittement local de sa prise", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async () => ({ text: "Témoin avant lancement" }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const x = await prepared();
  const runId = await admitDelayed(x);
  const claim = holdClaimAcknowledgement(runId);
  try {
    const running = await claim.waitForCommit();
    expect(run).not.toHaveBeenCalled();
    const cancelled = await call(x.a, "POST", `${x.R}/runs/${runId}/cancel`, {
      requestKey: randomUUID(),
    });
    expect(cancelled.status).toBe(200);
    expect((await cancelled.json()).run).toMatchObject({
      id: runId,
      state: "cancelled",
      receipt: null,
    });
    const durable = await claim.readRun();
    expect(durable).toMatchObject({
      state: "cancelled",
      receipt: null,
      lease_owner: null,
      lease_until: null,
      reserved: false,
    });
    expect(BigInt(durable.lease_generation)).toBe(BigInt(running.lease_generation) + 1n);
    expect(claim.finished()).toBe(false);
    claim.resume();
    await claim.waitForDispatch();
    expect(
      run,
      "Un terminal annulé ne doit pas déclencher l’exécuteur après le COMMIT de prise.",
    ).not.toHaveBeenCalled();
    expect(await claim.readRun()).toEqual(durable);
    expect(
      (
        await pool.query("SELECT state,retry_count,data FROM crewmunk_e3_jobs.job WHERE id=$1", [
          runId,
        ])
      ).rows[0],
    ).toEqual({ state: "cancelled", retry_count: 0, data: { runId } });
    expect(await terminalEvents(runId)).toBe(1);
  } finally {
    claim.close();
  }
});

it("E7-DISPATCH-01 ne démarre pas après le retrait E1 de l’admetteur", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async () => ({ text: "Témoin avant lancement" }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const x = await prepared();
  const manager = await login("accessOnly");
  const member = [fixture.projects.a, fixture.identities.e.id];
  const original = (
    await pool.query(
      "SELECT created_at FROM project_memberships WHERE project_id=$1 AND user_id=$2",
      member,
    )
  ).rows[0];
  expect(original.created_at).toBeInstanceOf(Date);
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.admit_recipe')", member);
  try {
    const actor = await login("e");
    const runId = await admitDelayed(x, actor);
    const claim = holdClaimAcknowledgement(runId);
    try {
      const running = await claim.waitForCommit();
      expect(run).not.toHaveBeenCalled();
      const removed = await call(
        manager,
        "DELETE",
        `/api/e1/projects/${member[0]}/members/${member[1]}`,
      );
      expect(removed.status).toBe(200);
      expect(await removed.json()).toMatchObject({ removed: true, cancelledInvitations: 0 });
      expect((await call(actor, "GET", x.R)).status).toBe(404);
      expect(await claim.readRun()).toEqual(running);
      expect(claim.finished()).toBe(false);
      claim.resume();
      await claim.waitForDispatch();
      const durable = await claim.readRun();
      expect(durable).toMatchObject({
        state: "failed",
        reason: "AUTHORIZATION_CHANGED",
        receipt: null,
        lease_owner: null,
        lease_until: null,
        reserved: false,
      });
      expect(BigInt(durable.lease_generation)).toBe(BigInt(running.lease_generation) + 1n);
      expect(await terminalEvents(runId)).toBe(1);
      expect(
        run,
        "Le retrait E1 est commis avant le retour local de la prise.",
      ).not.toHaveBeenCalled();
    } finally {
      claim.close();
    }
  } finally {
    await pool.query(
      "INSERT INTO project_memberships(project_id,user_id,created_at) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      [...member, original.created_at],
    );
    await pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.read') ON CONFLICT DO NOTHING",
      member,
    );
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
      member,
    );
  }
});

async function terminalEvents(runId: string) {
  const events = await pool.query("SELECT 1 FROM outbox_events WHERE event_key=$1", [
    `workflow.run_terminal:${runId}`,
  ]);
  return events.rowCount;
}

for (const invalidation of ["session", "reservation"] as const) {
  it(`E7-DISPATCH-02 refuse une ${invalidation} échue avant le retour local de la prise`, async () => {
    const run = vi.fn<RecipeExecutor["run"]>(async () => ({ text: "Témoin avant lancement" }));
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
    const x = await prepared();
    const runId = await admitDelayed(x);
    const claim = holdClaimAcknowledgement(runId);
    try {
      const running = await claim.waitForCommit();
      if (invalidation === "session") {
        const ended = await call(x.a, "POST", "/api/e1/logout", {});
        expect(ended.status).toBe(200);
        expect(await ended.json()).toEqual({ signedOut: true });
        expect((await call(x.a, "GET", "/api/e1/session")).status).toBe(401);
      } else {
        const expired = await pool.query(
          `UPDATE workflow_reservations SET lease_until=clock_timestamp()-interval '1 second'
           WHERE run_id=$1 AND lease_generation=$2 AND lease_owner=$3
           RETURNING lease_until<clock_timestamp() AS expired`,
          [runId, running.lease_generation, running.lease_owner],
        );
        expect(expired.rows).toEqual([{ expired: true }]);
      }
      expect(await claim.readRun()).toEqual(running);
      expect(claim.finished()).toBe(false);
      claim.resume();
      await claim.waitForDispatch();
      expect(
        run,
        `Un bail encore valide ne suffit pas sans ${invalidation} active.`,
      ).not.toHaveBeenCalled();
      const durable = await claim.readRun();
      expect(durable).toMatchObject({
        ...(invalidation === "session"
          ? { state: "failed", reason: "SESSION_ENDED" }
          : { state: "uncertain", reason: "LEASE_LOST" }),
        receipt: null,
        reserved: false,
        lease_owner: null,
        lease_until: null,
      });
      expect(BigInt(durable.lease_generation)).toBe(BigInt(running.lease_generation) + 1n);
      expect(await terminalEvents(runId)).toBe(1);
    } finally {
      claim.close();
    }
  });
}

it("E7-DISPATCH-03 recontrôle l’échéance après l’obtention du verrou de réservation", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async () => ({ text: "Témoin avant lancement" }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const x = await prepared();
  const runId = await admitDelayed(x);
  const claim = holdClaimAcknowledgement(runId);
  try {
    const running = await claim.waitForCommit();
    const locker = await pool.connect();
    try {
      const window = await pool.query(
        `UPDATE workflow_reservations SET lease_until=clock_timestamp()+interval '3 seconds'
         WHERE run_id=$1 AND lease_generation=$2 AND lease_owner=$3`,
        [runId, running.lease_generation, running.lease_owner],
      );
      expect(window.rowCount).toBe(1);
      const { pid } = (await locker.query("SELECT pg_backend_pid() pid")).rows[0];
      await locker.query("BEGIN");
      const locked = await locker.query(
        "SELECT 1 FROM workflow_reservations WHERE run_id=$1 FOR UPDATE",
        [runId],
      );
      expect(locked.rowCount).toBe(1);
      claim.resume();
      const readWait = async () =>
        (
          await pool.query(
            `SELECT EXISTS (
              SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
              AND query LIKE '%workflow_reservations%' AND $1=ANY(pg_blocking_pids(pid))
            ) AS blocked, EXISTS (
              SELECT 1 FROM workflow_reservations WHERE run_id=$2 AND lease_until>clock_timestamp()
            ) AS live`,
            [pid, runId],
          )
        ).rows[0];
      const polling = { timeout: 4500, interval: 50 };
      await expect.poll(readWait, polling).toEqual({ blocked: true, live: true });
      await expect.poll(readWait, polling).toEqual({ blocked: true, live: false });
      expect(run).not.toHaveBeenCalled();
      expect(await claim.readRun()).toEqual(running);
    } finally {
      // Releasing the lock without updating the row avoids forcing a fresh read.
      await locker.query("ROLLBACK");
      locker.release();
    }
    await claim.waitForDispatch();
    expect(run, "L’échéance n’était plus valide à l’obtention du verrou.").not.toHaveBeenCalled();
    const durable = await claim.readRun();
    expect(durable).toMatchObject({
      state: "uncertain",
      reason: "LEASE_LOST",
      receipt: null,
      reserved: false,
      lease_owner: null,
      lease_until: null,
    });
    expect(BigInt(durable.lease_generation)).toBe(BigInt(running.lease_generation) + 1n);
    expect(await terminalEvents(runId)).toBe(1);
  } finally {
    claim.close();
  }
});

it("expired admission session prevents a held result after release", async () => {
  const gate = held();
  await start(gate.executor);
  const x = await prepared();
  const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const { run } = await admitted.json();
  await gate.started;
  await pool.query(
    "UPDATE session SET expires_at=clock_timestamp()-interval '1 second' WHERE id=(SELECT admitted_session_id FROM workflow_runs WHERE id=$1)",
    [run.id],
  );
  gate.release();
  await observed(run.id, ["failed"]);
  const row = (
    await pool.query("SELECT state,reason,receipt FROM workflow_runs WHERE id=$1", [run.id])
  ).rows[0];
  expect(row.state).toBe("failed");
  // COLLAB17 (CLR-B11): only the session ended; the member's authority did not change.
  expect(row.reason).toBe("SESSION_ENDED");
  expect(row.receipt).toBeNull();
  const fresh = await login();
  const view = (await (await call(fresh, "GET", x.R)).json()).request;
  expect(view.taskEligibility[0]).toMatchObject({ taskKey: "local", canAdmit: true });
  const again = await call(fresh, "POST", `${x.R}/tasks/local/runs`, {
    ...x.admitBody,
    requestKey: randomUUID(),
    expectedVersion: view.version,
  });
  expect(again.status, "SESSION-01 the same member was refused a new attempt").toBe(202);
  const next = (await again.json()).run;
  expect(next.id).not.toBe(run.id);
  await observed(next.id, ["simulated"]);
});

async function currentAdmission(x: Awaited<ReturnType<typeof prepared>>, cookie = x.a) {
  const view = (await (await call(cookie, "GET", x.R)).json()).request;
  return {
    ...x,
    admitBody: { ...x.admitBody, requestKey: randomUUID(), expectedVersion: view.version },
  };
}
async function attemptLineage(id: string) {
  return (
    await pool.query(
      `SELECT id,request_id,plan_revision,task_key,actor_id,admitted_session_id,
              admitted_generation::text,request_key,fingerprint,basis_hash,business_dependency_hash
       FROM workflow_runs WHERE id=$1`,
      [id],
    )
  ).rows[0];
}
async function newSession(who: "a" | "b") {
  const user = fixture.identities[who].id;
  const before = await pool.query("SELECT id FROM session WHERE user_id=$1", [user]);
  const cookie = await login(who);
  const {
    rows: [created],
  } = await pool.query("SELECT id FROM session WHERE user_id=$1 AND NOT (id=ANY($2::text[]))", [
    user,
    before.rows.map((row) => row.id),
  ]);
  return { cookie, id: created.id as string };
}

it("COLLAB17-01 a forged queue completion never becomes the attempt's result", async () => {
  const execute = vi.fn<RecipeExecutor["run"]>(async () => ({ text: "Témoin COLLAB17-01" }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run: execute });
  const x = await prepared();
  const runId = await admitDelayed(x);
  await stop();
  // The harness transport claims success without the worker's claim, dispatch or stop witness.
  const forged = await pool.query(
    `UPDATE crewmunk_e3_jobs.job SET state='completed',completed_on=clock_timestamp(),output=$2
     WHERE id=$1`,
    [runId, { state: "simulated", receipt: { kind: "simulated", externalCalls: 0 } }],
  );
  expect(forged.rowCount).toBe(1);
  // The admission lease lapsed as after a long outage, so the restart must decide on this run.
  await pool.query(
    "UPDATE workflow_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [runId],
  );
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run: execute });
  await observed(runId, ["uncertain", "simulated"]).catch(() => {});
  const row = (
    await pool.query("SELECT state,reason,receipt,started_at FROM workflow_runs WHERE id=$1", [
      runId,
    ])
  ).rows[0];
  // Free the slot for the next tests whatever this run became.
  if (row.state === "queued")
    await call(x.a, "POST", `${x.R}/runs/${runId}/cancel`, { requestKey: randomUUID() });
  expect(row, "FORGED-01 a forged completion was admitted or left pending").toEqual({
    state: "uncertain",
    reason: "RECOVERY_REQUIRED",
    receipt: null,
    started_at: null,
  });
  expect(execute).not.toHaveBeenCalled();
  const read = await call(x.a, "GET", `${x.R}/runs/${runId}`);
  expect((await read.json()).run).toMatchObject({ id: runId, state: "uncertain", receipt: null });
});

it("COLLAB17-02 a restart resumes the pinned attempt; only a new admission takes a new mandate", async () => {
  const execute = vi.fn<RecipeExecutor["run"]>(async () => ({ text: "Témoin COLLAB17-02" }));
  const harness = { protocol: RECIPE_EXECUTOR_PROTOCOL, run: execute };
  await start(harness);
  const x = await prepared();
  try {
    await resumeVersusNewAttempt(x, harness, execute);
  } finally {
    // A failed assertion must not leave a deferred run holding the slot for the next tests.
    const cookie = await login();
    const { rows } = await pool.query(
      "SELECT id FROM workflow_runs WHERE request_id=$1 AND state IN ('queued','running')",
      [x.r.id],
    );
    for (const { id } of rows)
      await call(cookie, "POST", `${x.R}/runs/${id}/cancel`, { requestKey: randomUUID() });
  }
});

async function resumeVersusNewAttempt(
  x: Awaited<ReturnType<typeof prepared>>,
  harness: RecipeExecutor,
  execute: ReturnType<typeof vi.fn<RecipeExecutor["run"]>>,
) {
  const resumedId = await admitDelayed(x);
  const pinned = await attemptLineage(resumedId);
  const other = await newSession("a");
  // The attempt's mandate and lineage are immutable: nothing may re-pin it to another mandate.
  for (const [column, value] of [
    ["admitted_session_id", other.id],
    ["admitted_generation", String(BigInt(pinned.admitted_generation) + 1n)],
    ["actor_id", fixture.identities.b.id],
    ["basis_hash", "0".repeat(64)],
    ["task_key", "other"],
    // L6-R3c: every column the 0043 lineage trigger freezes.
    ["request_id", randomUUID()],
    ["plan_revision", pinned.plan_revision + 1],
    ["request_key", randomUUID()],
    ["fingerprint", "f".repeat(64)],
    ["business_dependency_hash", "e".repeat(64)],
  ])
    await expect(
      pool.query(`UPDATE workflow_runs SET ${column}=$2 WHERE id=$1`, [resumedId, value]),
      `LINEAGE-01 ${column} of an admitted attempt was rewritten`,
    ).rejects.toMatchObject({ code: "23514" });
  // A budget pin is set once after the admission insert; a second write is refused.
  const pin = await pool.connect();
  try {
    await pin.query("BEGIN");
    await pin.query("UPDATE workflow_runs SET budget_reserved_cents=100 WHERE id=$1", [resumedId]);
    await expect(
      pin.query("UPDATE workflow_runs SET budget_reserved_cents=200 WHERE id=$1", [resumedId]),
      "LINEAGE-01 budget_reserved_cents of an admitted attempt was rewritten",
    ).rejects.toMatchObject({ code: "23514" });
  } finally {
    await pin.query("ROLLBACK");
    pin.release();
  }
  expect(await attemptLineage(resumedId)).toEqual(pinned);

  // A restart with the same harness profile resumes the same attempt under its own mandate.
  await stop();
  await start(harness);
  await makeEligible(resumedId);
  await observed(resumedId, ["simulated", "failed", "uncertain"]);
  expect(await attemptLineage(resumedId)).toEqual(pinned);
  expect(execute.mock.calls.map(([input]) => input.runId)).toEqual([resumedId]);

  // After the admitted session ends, a resume does not borrow another live session.
  const endedId = await admitDelayed(await currentAdmission(x));
  const ended = await attemptLineage(endedId);
  expect((await call(x.a, "POST", "/api/e1/logout", {})).status).toBe(200);
  await stop();
  await start(harness);
  await makeEligible(endedId);
  await observed(endedId, ["failed", "simulated", "uncertain"]);
  const stopped = (
    await pool.query("SELECT state,reason,receipt FROM workflow_runs WHERE id=$1", [endedId])
  ).rows[0];
  expect(stopped, "RESUME-01 the resumed attempt outlived its session").toEqual({
    state: "failed",
    reason: "SESSION_ENDED",
    receipt: null,
  });
  expect(await attemptLineage(endedId)).toEqual(ended);
  expect(execute).toHaveBeenCalledTimes(1);

  // An explicit new attempt by the same member takes its fresh session and current generation.
  const handover = await call(other.cookie, "GET", `${x.R}/tasks/local/handover`);
  expect((await handover.json()).status).toBe("not_required");
  const next = await currentAdmission(x, other.cookie);
  const admitted = await call(other.cookie, "POST", `${x.R}/tasks/local/runs`, next.admitBody);
  expect(admitted.status, "NEW-ATTEMPT-01 the member's new attempt was refused").toBe(202);
  const nextId = (await admitted.json()).run.id;
  await observed(nextId, ["simulated"]);
  const current = await pool.query(
    "SELECT generation::text FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
    [fixture.projects.a, fixture.identities.a.id],
  );
  expect(await attemptLineage(nextId)).toMatchObject({
    actor_id: ended.actor_id,
    task_key: ended.task_key,
    admitted_session_id: other.id,
    admitted_generation: current.rows[0]?.generation ?? ended.admitted_generation,
  });
  expect(other.id).not.toBe(ended.admitted_session_id);
  expect(await attemptLineage(endedId)).toEqual(ended);
  expect(execute).toHaveBeenCalledTimes(2);
}
it("read capability ABA invalidates an already held authority context", async () => {
  const gate = held();
  await start(gate.executor);
  const x = await prepared();
  const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const { run } = await admitted.json();
  await gate.started;
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
    [fixture.projects.a, fixture.identities.b.id],
  );
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [
    fixture.projects.a,
    fixture.identities.b.id,
  ]);
  gate.release();
  await observed(run.id, ["failed"]);
  expect(
    (await pool.query("SELECT receipt FROM workflow_runs WHERE id=$1", [run.id])).rows[0].receipt,
  ).toBeNull();
});
it("output NUL is rejected before SQL, without a false simulated receipt", async () => {
  await start({
    protocol: RECIPE_EXECUTOR_PROTOCOL,
    async run() {
      return { text: "public\0invalid" };
    },
  });
  const x = await prepared();
  const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const { run } = await admitted.json();
  await observed(run.id, ["failed"]);
  const row = (await pool.query("SELECT reason,receipt FROM workflow_runs WHERE id=$1", [run.id]))
    .rows[0];
  expect(row.reason).toBe("EXECUTION_FAILED");
  expect(row.receipt).toBeNull();
});
it("admission outbox failure rolls back run, reservation and the pg-boss send together", async () => {
  await start();
  const x = await prepared();
  await pool.query(
    `CREATE FUNCTION e3_qa_admit_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.type='workflow.run_admitted' AND NEW.project_id='${fixture.projects.a}'::uuid THEN RAISE EXCEPTION 'Public QA fault'; END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_admit_fault BEFORE INSERT ON outbox_events FOR EACH ROW EXECUTE FUNCTION e3_qa_admit_fault()`,
  );
  const before = (await pool.query("SELECT id FROM crewmunk_e3_jobs.job")).rows
    .map((x) => x.id)
    .sort();
  try {
    const response = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
    expect(response.status).toBe(500);
    expect(
      (await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [x.r.id])).rowCount,
    ).toBe(0);
    expect(
      (await pool.query("SELECT id FROM crewmunk_e3_jobs.job")).rows.map((x) => x.id).sort(),
    ).toEqual(before);
  } finally {
    await pool.query(
      "DROP TRIGGER e3_qa_admit_fault ON outbox_events; DROP FUNCTION e3_qa_admit_fault()",
    );
  }
});
async function loseWorkerLease() {
  const lease = (
    await pool.query(
      "SELECT pid FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND objsubid=1 AND objid=hashtext('crewmunk-e3-worker-v1')::oid AND granted",
    )
  ).rows;
  expect(lease).toHaveLength(1);
  expect(
    (await pool.query("SELECT pg_terminate_backend($1) killed", [lease[0].pid])).rows[0].killed,
  ).toBe(true);
}
it("loss of the owned worker advisory connection fences a held result and rejects further admission", async () => {
  const gate = held();
  let confirmStop = () => {};
  const stopped = new Promise<void>((resolve) => {
    confirmStop = resolve;
  });
  let entered = false;
  await start({
    ...gate.executor,
    async run() {
      entered = true;
      try {
        return await gate.executor.run();
      } finally {
        confirmStop();
      }
    },
  });
  const x = await prepared();
  const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const { run } = await admitted.json();
  async function releaseFixtureCapacity() {
    // This test owns the in-process executor and independently observed its exit.
    await stopped;
    const cleanup = await pool.connect();
    try {
      await cleanup.query("BEGIN");
      await cleanup.query(
        "UPDATE workflow_runs SET local_stopped_at=clock_timestamp() WHERE id=$1 AND local_dispatch_generation IS NOT NULL AND local_stopped_at IS NULL",
        [run.id],
      );
      await cleanup.query("DELETE FROM workflow_reservations WHERE run_id=$1", [run.id]);
      await cleanup.query("COMMIT");
    } catch (error) {
      await cleanup.query("ROLLBACK");
      throw error;
    } finally {
      cleanup.release();
    }
  }
  try {
    await gate.started;
    await loseWorkerLease();
    gate.release();
    await stopped;
    await expect.poll(async () => (await call("", "GET", "/readyz")).status).toBe(503);
    const current = await call(x.a, "GET", x.R);
    const version = (
      await pool.query("SELECT version FROM workflow_requests WHERE id=$1", [x.r.id])
    ).rows[0].version;
    const refused = await call(x.a, "POST", `${x.R}/tasks/local/runs`, {
      ...x.admitBody,
      requestKey: randomUUID(),
      expectedVersion: version,
    });
    expect(current.status).toBe(500);
    expect(refused.status).toBe(500);
    await stop();
    await pool.query(
      "UPDATE workflow_runs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1 AND state='running'",
      [run.id],
    );
    const execute = vi.fn(gate.executor.run);
    await start({ ...gate.executor, run: execute });
    await observed(run.id, ["uncertain"]);
    const persisted = (
      await pool.query(
        `SELECT state,receipt,local_stopped_at,
                EXISTS (SELECT FROM workflow_reservations WHERE run_id=$1) AS reserved
         FROM workflow_runs WHERE id=$1`,
        [run.id],
      )
    ).rows[0];
    expect(persisted).toEqual({
      state: "uncertain",
      receipt: null,
      local_stopped_at: null,
      reserved: true,
    });
    const next = await prepared();
    const blocked = await call(next.a, "POST", `${next.R}/tasks/local/runs`, next.admitBody);
    expect(blocked.status).toBe(409);
    expect((await blocked.json()).error.code).toBe("CAPACITY_BUSY");
    expect(execute).not.toHaveBeenCalled();
    expect(
      (await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [x.r.id])).rowCount,
    ).toBe(1);
  } finally {
    gate.release();
    await stop();
    if (entered) await releaseFixtureCapacity();
  }
});
it("E7-REPRISE-BAIL-01 préserve le bail repris après la perte du worker en démarrage", async () => {
  await start();
  const request = await prepared();
  await pool.query(`
    CREATE FUNCTION e7_qa_defer_recovery_job() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.start_after := clock_timestamp() + interval '1 hour';
      RETURN NEW;
    END $$;
    CREATE TRIGGER e7_qa_defer_recovery_job BEFORE INSERT ON crewmunk_e3_jobs.job
      FOR EACH ROW EXECUTE FUNCTION e7_qa_defer_recovery_job();
  `);
  let runId: string;
  try {
    const admitted = await call(
      request.a,
      "POST",
      `${request.R}/tasks/local/runs`,
      request.admitBody,
    );
    expect(admitted.status).toBe(202);
    runId = (await admitted.json()).run.id;
  } finally {
    await pool.query(`
      DROP TRIGGER e7_qa_defer_recovery_job ON crewmunk_e3_jobs.job;
      DROP FUNCTION e7_qa_defer_recovery_job();
    `);
  }
  try {
    await stop();

    const expiredOwner = randomUUID();
    const expired = await pool.query(
      `WITH expired AS (
         UPDATE workflow_runs SET state='running',started_at=clock_timestamp()-interval '1 minute',
           lease_owner=$2,lease_until=clock_timestamp()-interval '1 second',lease_generation=1
         WHERE id=$1 AND state='queued' RETURNING *
       )
       UPDATE workflow_reservations reservation
       SET lease_generation=expired.lease_generation,lease_owner=expired.lease_owner,
           lease_until=expired.lease_until
       FROM expired WHERE reservation.run_id=expired.id`,
      [runId, expiredOwner],
    );
    expect(expired.rowCount).toBe(1);

    const servicesA = createApplicationServices(context);
    const workerA = new WorkflowWorker(servicesA, new SnapshotStore(context.artifactRoot));
    let resumeA = () => {};
    const paused = new Promise<void>((resolve) => {
      resumeA = resolve;
    });
    const query = servicesA.pool.query;
    let selectedRun = false;
    const barrier = vi.spyOn(servicesA.pool, "query").mockImplementation((...args) => {
      const result = Reflect.apply(query, servicesA.pool, args);
      if (!String(args[0]).startsWith("SELECT id FROM workflow_runs WHERE state IN")) return result;
      return (async () => {
        const selected = (await result) as unknown as { rows: { id: string }[] };
        selectedRun = selected.rows.some(({ id }) => id === runId);
        await paused;
        return selected;
      })();
    });
    const startupA = workerA.start().then(
      () => undefined,
      (error: unknown) => error,
    );
    const gateB = held();
    const executeB = vi.fn(gateB.executor.run);
    const options = { interval: 20, timeout: 5000 };
    const ownership = async () =>
      (
        await pool.query(
          `SELECT run.state,run.started_at,run.lease_owner,run.lease_generation,run.lease_until,
             run.lease_until>clock_timestamp() AS fresh, reservation.run_id AS reserved_run,
             reservation.lease_owner AS reserved_owner,
             reservation.lease_generation AS reserved_generation,
             reservation.lease_until AS reserved_until
           FROM workflow_runs run LEFT JOIN workflow_reservations reservation ON reservation.run_id=run.id
           WHERE run.id=$1`,
          [runId],
        )
      ).rows[0];
    const jobState = async () =>
      (await pool.query("SELECT state FROM crewmunk_e3_jobs.job WHERE id=$1", [runId])).rows[0]
        ?.state;
    try {
      await expect.poll(() => selectedRun, options).toBe(true);
      const { rows: lease } = await pool.query(
        "SELECT pid FROM pg_locks WHERE locktype='advisory' AND objsubid=1 AND objid=hashtext('crewmunk-e3-worker-v1')::oid AND granted",
      );
      expect(lease).toHaveLength(1);
      expect(
        (await pool.query("SELECT pg_terminate_backend($1, 2000) killed", [lease[0].pid])).rows[0]
          .killed,
      ).toBe(true);
      expect(
        (
          await pool.query(
            "UPDATE crewmunk_e3_jobs.job SET start_after=clock_timestamp()-interval '1 second' WHERE id=$1 AND state='created'",
            [runId],
          )
        ).rowCount,
      ).toBe(1);
      await start({ ...gateB.executor, run: executeB });
      await expect.poll(() => executeB.mock.calls.length, options).toBe(1);

      expect(await jobState()).toBe("active");
      const fresh = await ownership();
      expect(fresh).toMatchObject({ state: "running", fresh: true, reserved_run: runId });
      expect(fresh.lease_owner).toEqual(expect.any(String));
      expect(fresh.lease_owner).not.toBe(expiredOwner);
      expect(fresh.reserved_owner).toBe(fresh.lease_owner);
      expect(fresh.reserved_generation).toBe(fresh.lease_generation);
      expect(fresh.reserved_until).toEqual(fresh.lease_until);

      resumeA();
      expect(await startupA).toBeInstanceOf(Error);
      expect(await ownership()).toEqual(fresh);
      gateB.release();
      await expect.poll(jobState, options).toBe("completed");

      const final = await ownership();
      expect(final).toMatchObject({
        state: "simulated",
        lease_owner: null,
        reserved_run: null,
        lease_generation: String(Number(fresh.lease_generation) + 1),
      });
      expect(executeB).toHaveBeenCalledTimes(1);
      expect(
        (
          await pool.query(
            `SELECT receipt,
               (SELECT count(*)::int FROM outbox_events WHERE event_key=$2) AS terminal_events
             FROM workflow_runs WHERE id=$1`,
            [runId, `workflow.run_terminal:${runId}`],
          )
        ).rows[0],
      ).toMatchObject({ receipt: { kind: "simulated", externalCalls: 0 }, terminal_events: 1 });
    } finally {
      gateB.release();
      resumeA();
      await startupA;
      barrier.mockRestore();
      await workerA.close();
      await servicesA.pool.end();
    }
  } catch (error) {
    await stop();
    // Clean up only this run so a failing test cannot block later admissions.
    await pool.query("DELETE FROM crewmunk_e3_jobs.job WHERE id=$1", [runId]);
    await pool.query("DELETE FROM workflow_reservations WHERE run_id=$1", [runId]);
    await pool.query("DELETE FROM workflow_runs WHERE id=$1", [runId]);
    await pool.query("DELETE FROM outbox_events WHERE event_key=ANY($1::text[])", [
      [`workflow.run_admitted:${runId}`, `workflow.run_terminal:${runId}`],
    ]);
    throw error;
  }
});
it("roles remain labels and manage_access does not grant workflow authority", async () => {
  await start();
  const a = await login();
  const manager = await login("accessOnly");
  const reader = await login("e");
  const P = `/api/e3/projects/${fixture.projects.a}`;
  const route = `${P}/roles/${fixture.identities.e.id}/engineering`;
  expect((await call(manager, "PUT", route)).status).toBe(403);
  expect((await call(a, "PUT", route)).status).toBe(200);
  expect((await call(a, "PUT", route)).status).toBe(200);
  const config = await (await call(reader, "GET", `${P}/config`)).json();
  expect(config.capabilities.current).toEqual(["project.read"]);
  expect(
    (
      await pool.query(
        "SELECT 1 FROM workflow_role_history WHERE project_id=$1 AND target_id=$2 AND role=$3",
        [fixture.projects.a, fixture.identities.e.id, "engineering"],
      )
    ).rowCount,
  ).toBe(1);
});
it("exact origin is checked before malformed mutation body, and preview expiration stays refused", async () => {
  await start();
  const cookie = await login("c");
  const P = `/api/e3/projects/${fixture.projects.a}`;
  const hostile = await fetch(`${origin + P}/submission-previews`, {
    method: "POST",
    headers: {
      cookie,
      origin: "http://hostile.invalid",
      "content-type": "application/json",
      "x-crewmunk-csrf": "1",
    },
    body: "{",
  });
  expect(hostile.status).toBe(403);
  const made = await call(cookie, "POST", `${P}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      title: "Expiration",
      objective: "Refus",
      result: "Aucun partage",
      criteria: ["TTL"],
      impacts: "",
      target: { kind: "unqualified" },
    },
  });
  expect(made.status).toBe(201);
  const { preview } = await made.json();
  await pool.query(
    "UPDATE workflow_submission_previews SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1",
    [preview.id],
  );
  expect(
    (
      await call(cookie, "POST", `${P}/submission-previews/${preview.id}/confirm`, {
        sha256: preview.sha256,
      })
    ).status,
  ).toBe(409);
  expect(
    (
      await pool.query(
        "SELECT invalidated_at IS NOT NULL invalid FROM workflow_submission_previews WHERE id=$1",
        [preview.id],
      )
    ).rows[0].invalid,
  ).toBe(true);
});
it("a cross-project dependency is concealed and a local future-revision cycle is rejected", async () => {
  await start();
  const x = await prepared();
  const body = {
    requestKey: randomUUID(),
    expectedVersion: x.r.version,
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "local",
          title: "Cycle",
          deliverable: "Rien",
          criteria: ["Refus"],
          dependencies: [
            {
              requestId: x.r.id,
              planRevision: x.r.plan.revision + 1,
              taskKey: "local",
              milestone: "simulation_completed",
            },
          ],
        },
      ],
    },
  };
  const cyc = await call(x.a, "PUT", `${x.R}/plan`, body);
  expect(cyc.status).toBe(422);
  expect((await cyc.json()).error.code).toBe("DEPENDENCY_CYCLE");
  expect(
    (await call(x.a, "GET", `/api/e3/projects/${fixture.projects.b}/requests/${x.r.id}`)).status,
  ).toBe(404);
  const response = await call(x.a, "PUT", `${x.R}/plan`, {
    ...body,
    requestKey: randomUUID(),
    plan: {
      ...body.plan,
      tasks: [
        {
          ...body.plan.tasks[0],
          dependencies: [
            {
              requestId: randomUUID(),
              planRevision: 1,
              taskKey: "local",
              milestone: "simulation_completed",
            },
          ],
        },
      ],
    },
  });
  expect(response.status).toBe(404);
});
it("adopter authority ABA is fenced even when that adopter is not a plan author or reviewer", async () => {
  const gate = held();
  await start(gate.executor);
  const x = await prepared();
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.admit_recipe')", [
    fixture.projects.a,
    fixture.identities.c.id,
  ]);
  try {
    const c = await login("c");
    const current = (await (await call(c, "GET", x.R)).json()).request;
    const admitted = await call(c, "POST", `${x.R}/tasks/local/runs`, {
      ...x.admitBody,
      expectedVersion: current.version,
      basisHash: current.approvalBasisHash,
    });
    expect(admitted.status).toBe(202);
    const { run } = await admitted.json();
    await gate.started;
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
      [fixture.projects.a, fixture.identities.c.id],
    );
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [
      fixture.projects.a,
      fixture.identities.c.id,
    ]);
    gate.release();
    await observed(run.id, ["simulated", "failed", "cancelled", "uncertain"]);
    const row = (await pool.query("SELECT state,receipt FROM workflow_runs WHERE id=$1", [run.id]))
      .rows[0];
    expect(row.state).toBe("failed");
    expect(row.receipt).toBeNull();
  } finally {
    gate.release();
    await app?.close();
    app = undefined;
    await pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
      [fixture.projects.a, fixture.identities.c.id],
    );
  }
});
it("a plan within every published field/task limit is accepted above 128 KiB of JSON", async () => {
  await start();
  const x = await prepared();
  const tasks = Array.from({ length: 6 }, (_, i) => ({
    key: `part${i}`,
    title: "Plan borné",
    deliverable: "d".repeat(4096),
    criteria: Array.from({ length: 20 }, () => "c".repeat(1024)),
    dependencies: [],
  }));
  const response = await call(x.a, "PUT", `${x.R}/plan`, {
    requestKey: randomUUID(),
    expectedVersion: x.r.version,
    plan: { format: "e3-plan-v1", tasks },
  });
  expect(response.status).toBe(200);
});
it("medium risk remains blocked even after a fresh human approval of that exact basis", async () => {
  await start();
  const x = await prepared();
  const triage = await call(x.a, "PUT", `${x.R}/triage`, {
    requestKey: randomUUID(),
    expectedVersion: x.r.version,
    channel: "application",
    risk: "medium",
    priority: 1,
  });
  expect(triage.status).toBe(200);
  let r = (await triage.json()).request;
  const decision = await call(x.b, "POST", `${x.R}/decisions`, {
    requestKey: randomUUID(),
    expectedVersion: r.version,
    basisHash: r.approvalBasisHash,
    choice: "approve",
    comment: "Accord ne supplantant pas la politique de risque",
  });
  expect(decision.status).toBe(201);
  r = (await decision.json()).request;
  expect(r.taskEligibility[0].blockedReasons).toContain("RISK_BLOCKED");
  const admission = await call(x.a, "POST", `${x.R}/tasks/local/runs`, {
    requestKey: randomUUID(),
    expectedVersion: r.version,
    basisHash: r.approvalBasisHash,
    planRevision: r.plan.revision,
  });
  expect(admission.status).toBe(422);
  expect((await admission.json()).error.code).toBe("RISK_BLOCKED");
});
// CLR-B14: a channel whose execution is disabled stays unadmittable after a fresh approval.
it("B14-02 a disabled execution channel cannot be admitted even with a current approval", async () => {
  await start();
  const x = await prepared();
  const triage = await call(x.a, "PUT", `${x.R}/triage`, {
    requestKey: randomUUID(),
    expectedVersion: x.r.version,
    channel: "documentation",
    risk: "low",
    priority: 1,
  });
  expect(triage.status).toBe(200);
  let r = (await triage.json()).request;
  const decision = await call(x.b, "POST", `${x.R}/decisions`, {
    requestKey: randomUUID(),
    expectedVersion: r.version,
    basisHash: r.approvalBasisHash,
    choice: "approve",
    comment: "Accord sans canal d’exécution",
  });
  expect(decision.status).toBe(201);
  r = (await decision.json()).request;
  expect(r.taskEligibility[0].blockedReasons).toContain("CHANNEL_UNAVAILABLE");
  const admission = await call(x.a, "POST", `${x.R}/tasks/local/runs`, {
    requestKey: randomUUID(),
    expectedVersion: r.version,
    basisHash: r.approvalBasisHash,
    planRevision: r.plan.revision,
  });
  expect(admission.status).toBe(422);
  expect((await admission.json()).error.code).toBe("RISK_BLOCKED");
  expect(
    (await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [x.r.id])).rowCount,
  ).toBe(0);
});
it("target plan revision durably invalidates current dependent plans, agreements and a held completion transitively", async () => {
  await start();
  const q = await prepared();
  const admittedQ = await call(q.a, "POST", `${q.R}/tasks/local/runs`, q.admitBody);
  expect(admittedQ.status).toBe(202);
  const qRun = (await admittedQ.json()).run;
  await observed(qRun.id, ["simulated"]);
  await app?.close();
  app = undefined;
  const gate = held();
  await start(gate.executor);
  const dependent = async (target: Awaited<ReturnType<typeof prepared>>) => {
    const x = await prepared();
    const plan = {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "local",
          title: "Dépendant",
          deliverable: "Recette",
          criteria: ["Version exacte"],
          dependencies: [
            {
              requestId: target.r.id,
              planRevision: target.r.plan.revision,
              taskKey: "local",
              milestone: "simulation_completed",
            },
          ],
        },
      ],
    };
    const saved = await call(x.a, "PUT", `${x.R}/plan`, {
      requestKey: randomUUID(),
      expectedVersion: x.r.version,
      plan,
    });
    expect(saved.status).toBe(200);
    x.r = (await saved.json()).request;
    const approval = await call(x.b, "POST", `${x.R}/decisions`, {
      requestKey: randomUUID(),
      expectedVersion: x.r.version,
      basisHash: x.r.approvalBasisHash,
      choice: "approve",
      comment: "",
    });
    expect(approval.status).toBe(201);
    x.r = (await approval.json()).request;
    return x;
  };
  const p = await dependent(q);
  const transitive = await dependent(p);
  expect(p.r.taskEligibility[0].canAdmit).toBe(true);
  expect(transitive.r.decisions.some((d: { invalidated: boolean }) => !d.invalidated)).toBe(true);
  const admittedP = await call(p.a, "POST", `${p.R}/tasks/local/runs`, {
    requestKey: randomUUID(),
    expectedVersion: p.r.version,
    basisHash: p.r.approvalBasisHash,
    planRevision: p.r.plan.revision,
  });
  expect(admittedP.status).toBe(202);
  const pRun = (await admittedP.json()).run;
  await gate.started;
  const currentQ = (await (await call(q.a, "GET", q.R)).json()).request;
  // UI-FLOW U1: saving the same plan writes nothing, so the new revision renames the task.
  const changed = await call(q.a, "PUT", `${q.R}/plan`, {
    requestKey: randomUUID(),
    expectedVersion: currentQ.version,
    plan: {
      ...currentQ.plan.payload,
      tasks: currentQ.plan.payload.tasks.map((task: { title: string }) => ({
        ...task,
        title: `${task.title} revue`,
      })),
    },
  });
  expect(changed.status).toBe(200);
  for (const x of [p, transitive]) {
    const current = (await (await call(x.a, "GET", x.R)).json()).request;
    expect(current.taskEligibility[0].blockedReasons).toContain("CONTEXT_STALE");
    expect(current.decisions.every((d: { invalidated: boolean }) => d.invalidated)).toBe(true);
  }
  gate.release();
  await observed(pRun.id, ["failed"]);
  const persisted = (
    await pool.query("SELECT state,reason,receipt FROM workflow_runs WHERE id=$1", [pRun.id])
  ).rows[0];
  expect(persisted.state).toBe("failed");
  expect(persisted.reason).toBe("CONTEXT_CHANGED");
  expect(persisted.receipt).toBeNull();
});
it("cancel response exposes the same committed request version as the next fresh read", async () => {
  const gate = held();
  await start(gate.executor);
  const x = await prepared();
  const admitted = await call(x.a, "POST", `${x.R}/tasks/local/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const { run } = await admitted.json();
  await gate.started;
  const response = await call(x.a, "POST", `${x.R}/runs/${run.id}/cancel`, {
    requestKey: randomUUID(),
  });
  expect(response.status).toBe(200);
  const cancelled = await response.json();
  const current = (await (await call(x.a, "GET", x.R)).json()).request;
  expect(cancelled.requestVersion).toBe(current.version);
  gate.release();
});
it("local dependencies must target the revision being created rather than a historical own plan", async () => {
  await start();
  const x = await prepared();
  const response = await call(x.a, "PUT", `${x.R}/plan`, {
    requestKey: randomUUID(),
    expectedVersion: x.r.version,
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "local",
          title: "Référence locale périmée",
          deliverable: "Refus",
          criteria: ["Révision en création seulement"],
          dependencies: [
            {
              requestId: x.r.id,
              planRevision: x.r.plan.revision,
              taskKey: "local",
              milestone: "simulation_completed",
            },
          ],
        },
      ],
    },
  });
  expect(response.status).toBe(422);
  expect((await response.json()).error.code).toBe("PLAN_INVALID");
});
it("two concurrent cross-request dependency edits cannot commit a cycle in the current project graph", async () => {
  await start();
  const p = await prepared();
  const q = await prepared();
  const body = (x: typeof p, target: typeof p) => ({
    requestKey: randomUUID(),
    expectedVersion: x.r.version,
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "local",
          title: "DAG courant",
          deliverable: "Recette",
          criteria: ["Aucun cycle"],
          dependencies: [
            {
              requestId: target.r.id,
              planRevision: target.r.plan.revision,
              taskKey: "local",
              milestone: "simulation_completed",
            },
          ],
        },
      ],
    },
  });
  const responses = await Promise.all([
    call(p.a, "PUT", `${p.R}/plan`, body(p, q)),
    call(q.a, "PUT", `${q.R}/plan`, body(q, p)),
  ]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 422]);
  const rejected = responses.find((r) => r.status === 422);
  if (!rejected) throw new Error("Cycle non refusé.");
  expect((await rejected.json()).error.code).toBe("DEPENDENCY_CYCLE");
});
it("published task limit rejects overflow as an explicit named business limit", async () => {
  await start();
  const x = await prepared();
  const response = await call(x.a, "PUT", `${x.R}/plan`, {
    requestKey: randomUUID(),
    expectedVersion: x.r.version,
    plan: {
      format: "e3-plan-v1",
      tasks: Array.from({ length: 31 }, (_, i) => ({
        key: `part${i}`,
        title: "Dépassement public",
        deliverable: "Un reçu",
        criteria: ["Vérifiable"],
        dependencies: [],
      })),
    },
  });
  expect(response.status).toBe(422);
  const body = await response.json();
  expect(body.error.code).toBe("LIMIT_EXCEEDED");
  expect(body.error.limit).toBe("tasksPerPlan");
});

for (const timing of ["deferred", "claim-in-flight", "claim-committing"] as const) {
  it(`E7-BAIL-01 preserves the same job after losing the worker lease (${timing})`, async () => {
    const oldRun = vi.fn(async () => ({ text: "L'ancien exécuteur ne doit pas démarrer." }));
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run: oldRun });
    const request = await prepared();
    const runId = await admitDelayed(request);
    const readClaim = async () =>
      (
        await pool.query(
          "SELECT state,started_at,lease_owner,lease_until,lease_generation FROM workflow_runs WHERE id=$1",
          [runId],
        )
      ).rows[0];
    const readSlot = async () =>
      (
        await pool.query(
          "SELECT lease_owner,lease_until,lease_generation FROM workflow_reservations WHERE resource='local-simulation' AND run_id=$1",
          [runId],
        )
      ).rows;
    const admittedClaim = await readClaim();
    const admittedSlot = await readSlot();
    expect(admittedClaim).toMatchObject({ state: "queued", started_at: null, lease_owner: null });
    expect(admittedSlot).toHaveLength(1);
    const readJob = async () =>
      (
        await pool.query(
          "SELECT state,retry_count,started_on FROM crewmunk_e3_jobs.job WHERE id=$1",
          [runId],
        )
      ).rows[0];
    const poll = { timeout: 4500, interval: 100 };
    let resumed = false;

    try {
      const expectLost = () =>
        expect
          .poll(async () => {
            const response = await call(
              request.a,
              "GET",
              request.R,
              undefined,
              AbortSignal.timeout(250),
            ).catch(() => undefined);
            return response?.status;
          }, poll)
          .toBe(500);
      if (timing !== "deferred") {
        const locker = await pool.connect();
        const commitLock = 886723;
        let triggerInstalled = false;
        try {
          const { pid } = (await locker.query("SELECT pg_backend_pid() AS pid")).rows[0];
          const blockedQuery =
            timing === "claim-in-flight"
              ? "SELECT id FROM projects WHERE id=$1 FOR UPDATE"
              : "COMMIT";
          if (timing === "claim-in-flight") {
            await locker.query("BEGIN");
            await locker.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [
              fixture.projects.a,
            ]);
          } else {
            await locker.query("SELECT pg_advisory_lock($1)", [commitLock]);
            await pool.query(`
              CREATE FUNCTION e7_qa_pause_claim_commit() RETURNS trigger LANGUAGE plpgsql AS $$
              BEGIN
                PERFORM pg_advisory_xact_lock(${commitLock});
                RETURN NEW;
              END $$;
              CREATE CONSTRAINT TRIGGER e7_qa_pause_claim_commit AFTER UPDATE ON workflow_runs
                DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
                WHEN (OLD.state='queued' AND NEW.state='running')
                EXECUTE FUNCTION e7_qa_pause_claim_commit();
            `);
            triggerInstalled = true;
          }
          await makeEligible(runId);
          await expect
            .poll(async () => {
              const { rows } = await pool.query(
                `SELECT EXISTS (
                   SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
                   AND query=$2 AND $1=ANY(pg_blocking_pids(pid))
                 ) AS waiting`,
                [pid, blockedQuery],
              );
              return rows[0]?.waiting;
            }, poll)
            .toBe(true);
          expect(await readJob()).toMatchObject({ state: "active", retry_count: 0 });
          await loseWorkerLease();
          await expectLost();
        } finally {
          try {
            if (timing === "claim-in-flight") await locker.query("ROLLBACK");
            else await locker.query("SELECT pg_advisory_unlock($1)", [commitLock]);
          } finally {
            locker.release();
          }
          if (triggerInstalled)
            await pool.query(`
              DROP TRIGGER e7_qa_pause_claim_commit ON workflow_runs;
              DROP FUNCTION e7_qa_pause_claim_commit();
            `);
        }
        await expect.poll(readJob, poll).toMatchObject({ state: "retry", retry_count: 0 });
      } else {
        await loseWorkerLease();
        await expectLost();
        await makeEligible(runId);
        // The original worker stays online alone for longer than its polling interval.
        await new Promise((resolve) => setTimeout(resolve, 2500));
        expect(await readJob()).toEqual({ state: "created", retry_count: 0, started_on: null });
      }

      expect(oldRun).not.toHaveBeenCalled();
      // The claim transaction was rolled back on the lost PostgreSQL session.
      // The retired worker must leave the admitted run and its slot untouched.
      expect(await readClaim()).toEqual(admittedClaim);
      expect(await readSlot()).toEqual(admittedSlot);
      expect(
        (await pool.query("SELECT state FROM workflow_requests WHERE id=$1", [request.r.id])).rows,
      ).toEqual([{ state: "queued" }]);
      expect((await call(request.a, "GET", "/api/e1/session")).status).toBe(200);
      const successor = vi.fn(async () => ({ text: "Résultat synthétique du pair E3 suivant." }));
      await stop();
      await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run: successor });
      await observed(runId, ["simulated"]);
      await expect.poll(readJob, poll).toMatchObject({
        state: "completed",
        retry_count: timing === "deferred" ? 0 : 1,
      });
      expect(successor).toHaveBeenCalledTimes(1);
      const result = await call(request.a, "GET", `${request.R}/runs/${runId}`);
      expect(result.status).toBe(200);
      expect((await result.json()).run).toMatchObject({
        id: runId,
        state: "simulated",
        receipt: { kind: "simulated", externalCalls: 0 },
      });
      resumed = true;
    } finally {
      if (!resumed) {
        await stop();
        await start();
        const cleanup = await call(request.a, "POST", `${request.R}/runs/${runId}/cancel`, {
          requestKey: randomUUID(),
        });
        expect(cleanup.status).toBe(200);
      }
    }
  });
}

// E10 lot 4 (PROJECT_MEMORY_PLAN.md §4): a task run's agent suggests extra checks for its
// candidate; each is decided once, and runs only within the plan's approved envelope while the
// project adds and runs tests itself.
const modern = { "x-crewmunk-project-representation": "3" };
const settingsPath = `/api/e1/projects/${fixture.projects.a}/test-settings`;
async function testMode(cookie: string, mode: "propose" | "auto_within_budget") {
  let current = await (await call(cookie, "GET", settingsPath)).json();
  if (current.mode !== mode) {
    const changed = await call(cookie, "PUT", settingsPath, {
      mode,
      expectedRevision: current.revision,
    });
    expect(changed.status).toBe(200);
    current = await changed.json();
  }
  return { mode: current.mode, revision: current.revision };
}
const extraCheckPlan =
  (settings: { mode: "propose" | "auto_within_budget"; revision: number }) =>
  (): E3PlanPayload => ({
    format: "e3-plan-v1",
    budgetEur: 3,
    testSettings: settings,
    tasks: [
      {
        ...task("source", 1),
        extraChecks: {
          families: ["unit", "accessibility"],
          maxChecks: 2,
          maxMinutes: 5,
          maxCostEur: 1,
        },
      },
    ],
  });
const isCheck = (input: { task: { deliverable: string } }) =>
  input.task.deliverable.startsWith("Vérification complémentaire");
const suggestions = [
  { family: "unit", title: "Le bouton répond au clavier" },
  { family: "accessibility", title: "Le contraste reste lisible", testSha256: "a".repeat(64) },
  // Outside the plan's families, then past its maximum of checks: both stay proposals.
  { family: "browser", title: "Le parcours complet passe" },
  { family: "unit", title: "Un cinquième contrôle" },
];
async function extraChecks(x: Awaited<ReturnType<typeof prepared>>) {
  const response = await call(x.a, "GET", x.R, undefined, undefined, modern);
  expect(response.status).toBe(200);
  return (await response.json()).request;
}

it("E10-EXTRA-01 admits the plan's checks once, within its envelope, and proposes the rest", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async (input) => ({
    text: input.task.deliverable,
    costCents: isCheck(input) ? 20 : 50,
    // A check's own run suggests nothing further: what it returns here is dropped.
    extraChecks: isCheck(input) ? [{ family: "unit", title: "Imbriqué" }] : suggestions,
  }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const settings = await testMode(await login(), "auto_within_budget");
  const x = await prepared(extraCheckPlan(settings), fixture.projects.a, modern);
  const runs = async () =>
    (
      await pool.query(
        `SELECT task_key,state,budget_reserved_cents,budget_spent_cents,extra_check_id,request_key,receipt
         FROM workflow_runs WHERE request_id=$1 ORDER BY queued_at,id`,
        [x.r.id],
      )
    ).rows;
  await expect
    .poll(async () => (await runs()).map((r) => [r.task_key, r.state]), { timeout: 25000 })
    .toEqual([
      ["source", "simulated"],
      ["source~1", "simulated"],
      ["source~2", "simulated"],
    ]);
  const rows = await runs();
  // Each check holds an equal share of the task's extra-check maximum: EUR 1 / 2.
  expect(rows.map((r) => [r.budget_reserved_cents, r.budget_spent_cents])).toEqual([
    [100, 50],
    [50, 20],
    [50, 20],
  ]);
  expect(rows.slice(1).every((r) => r.receipt.taskKey === "source")).toBe(true);
  expect(
    run.mock.calls.filter(([input]) => isCheck(input)).map(([input]) => input.task.criteria),
  ).toEqual([["Le bouton répond au clavier"], ["Le contraste reste lisible"]]);
  const view = await extraChecks(x);
  // The task's runs list its own attempt only; the checks carry theirs.
  expect(view.runs.map((r: { taskKey: string }) => r.taskKey)).toEqual(["source"]);
  expect(
    view.extraChecks.map((c: Record<string, unknown>) => [
      c.ordinal,
      c.family,
      c.decision,
      c.reason,
      (c.run as { state: string } | null)?.state ?? null,
    ]),
  ).toEqual([
    [1, "unit", "admitted", null, "simulated"],
    [2, "accessibility", "admitted", null, "simulated"],
    [3, "browser", "proposed", "SCOPE_EXCEEDED", null],
    [4, "unit", "proposed", "SCOPE_EXCEEDED", null],
  ]);
  expect(view.extraChecks[1].testSha256).toBe("a".repeat(64));
  expect(
    view.extraChecks.every(
      (c: { settingsRevision: number }) => c.settingsRevision === settings.revision,
    ),
  ).toBe(true);
  expect(view.budget).toEqual({ limitEur: 3, spentEur: 0.9, reservedEur: 0, availableEur: 2.1 });
  // Representation 2 reads neither the checks nor their runs.
  const legacy = (await (await call(x.a, "GET", x.R)).json()).request;
  expect(legacy.extraChecks).toBeUndefined();
  expect(legacy.runs).toHaveLength(1);
  // A decision is kept: neither a later sweep nor a direct write admits a check again.
  await expect(
    pool.query("UPDATE workflow_extra_checks SET decision=NULL WHERE id=$1", [
      view.extraChecks[2].id,
    ]),
  ).rejects.toThrow(/decided once/);
  await stop();
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  await new Promise((resolve) => setTimeout(resolve, 3000));
  expect((await runs()).length).toBe(3);
  expect(run).toHaveBeenCalledTimes(3);
}, 45000);

it("E10-EXTRA-02 in « Proposer les tests », every suggestion stays a proposal and nothing runs", async () => {
  // The setting is read and written through a first server; the tested one starts below.
  await start();
  const a = await login();
  const settings = await testMode(a, "propose");
  await stop();
  const run = vi.fn<RecipeExecutor["run"]>(async (input) => ({
    text: input.task.deliverable,
    costCents: 0,
    extraChecks: suggestions.slice(0, 2),
  }));
  try {
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
    const x = await prepared(extraCheckPlan(settings), fixture.projects.a, modern);
    await expect
      .poll(
        async () => (await extraChecks(x)).extraChecks.map((c: { decision: string }) => c.decision),
        {
          timeout: 25000,
        },
      )
      .toEqual(["proposed", "proposed"]);
    const view = await extraChecks(x);
    expect(view.extraChecks.map((c: { reason: string }) => c.reason)).toEqual([
      "MODE_PROPOSE",
      "MODE_PROPOSE",
    ]);
    // A later switch to « Ajouter et exécuter » does not re-arm them.
    await testMode(a, "auto_within_budget");
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const after = await extraChecks(x);
    expect(after.extraChecks.map((c: { decision: string }) => c.decision)).toEqual([
      "proposed",
      "proposed",
    ]);
    const children = await pool.query(
      "SELECT 1 FROM workflow_runs WHERE request_id=$1 AND extra_check_id IS NOT NULL",
      [x.r.id],
    );
    expect(children.rowCount).toBe(0);
    expect(run).toHaveBeenCalledTimes(1);
  } finally {
    await testMode(a, "auto_within_budget");
  }
}, 45000);

it("E10-EXTRA-03 a switch to « Proposer les tests » stops a running check and discards its result", async () => {
  await start();
  const a = await login();
  const settings = await testMode(a, "auto_within_budget");
  await stop();
  let begin: (() => void) | undefined;
  const checkStarted = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const run = vi.fn<RecipeExecutor["run"]>(async (input, signal) => {
    if (!isCheck(input))
      return { text: input.task.deliverable, costCents: 0, extraChecks: suggestions.slice(0, 1) };
    begin?.();
    // The check holds until the worker signals the stop.
    await new Promise((_resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
    );
    return { text: "trop tard", costCents: 0 };
  });
  try {
    await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
    const x = await prepared(extraCheckPlan(settings), fixture.projects.a, modern);
    await checkStarted;
    await testMode(a, "propose");
    const child = async () =>
      (
        await pool.query(
          "SELECT state,reason,receipt FROM workflow_runs WHERE request_id=$1 AND extra_check_id IS NOT NULL",
          [x.r.id],
        )
      ).rows;
    await expect
      .poll(async () => (await child()).map((r) => [r.state, r.reason]), { timeout: 15000 })
      .toEqual([["failed", "AUTHORIZATION_CHANGED"]]);
    expect((await child())[0].receipt).toBeNull();
    // Back to « Ajouter et exécuter »: the stopped check is not re-armed.
    await testMode(a, "auto_within_budget");
    await new Promise((resolve) => setTimeout(resolve, 3000));
    expect((await child()).map((r) => r.state)).toEqual(["failed"]);
    expect(run).toHaveBeenCalledTimes(2);
  } finally {
    await testMode(a, "auto_within_budget");
  }
}, 45000);

it("E10-EXTRA-04 two checks compete for the plan's last credit: one runs, the other is proposed", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async (input) => ({
    text: input.task.deliverable,
    costCents: isCheck(input) ? 50 : 100,
    extraChecks: suggestions.slice(0, 2),
  }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const settings = await testMode(await login(), "auto_within_budget");
  // EUR 1.50 in all: the task spends EUR 1, which leaves one check's EUR 0.50 share.
  const x = await prepared(
    () => ({ ...extraCheckPlan(settings)(), budgetEur: 1.5 }),
    fixture.projects.a,
    modern,
  );
  await expect
    .poll(
      async () =>
        (await extraChecks(x)).extraChecks.map((c: { decision: string; reason: string | null }) => [
          c.decision,
          c.reason,
        ]),
      { timeout: 25000 },
    )
    .toEqual([
      ["admitted", null],
      ["proposed", "BUDGET_EXHAUSTED"],
    ]);
  const children = await pool.query(
    "SELECT budget_reserved_cents FROM workflow_runs WHERE request_id=$1 AND extra_check_id IS NOT NULL",
    [x.r.id],
  );
  expect(children.rows).toEqual([{ budget_reserved_cents: 50 }]);
  await expect
    .poll(async () => (await extraChecks(x)).budget, { timeout: 15000 })
    .toEqual({ limitEur: 1.5, spentEur: 1.5, reservedEur: 0, availableEur: 0 });
}, 45000);

it("E10-EXTRA-05 bounds the envelope per task across attempts, hides a check's run from the run routes, refuses a stale plan", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async (input) => ({
    text: input.task.deliverable,
    costCents: isCheck(input) ? 20 : 50,
    extraChecks: isCheck(input) ? [] : suggestions.slice(0, 2),
  }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const settings = await testMode(await login(), "auto_within_budget");
  const x = await prepared(extraCheckPlan(settings), fixture.projects.a, modern);
  const decisions = async () =>
    (await extraChecks(x)).extraChecks.map((c: { decision: string; reason: string | null }) => [
      c.decision,
      c.reason,
    ]);
  const settled = async () =>
    (
      await pool.query(
        "SELECT 1 FROM workflow_runs WHERE request_id=$1 AND state IN ('queued','running')",
        [x.r.id],
      )
    ).rowCount === 0;
  await expect
    .poll(async () => [await decisions(), await settled()], { timeout: 25000 })
    .toEqual([
      [
        ["admitted", null],
        ["admitted", null],
      ],
      true,
    ]);
  // The run routes answer for task runs only: a check's run is read and stopped with its check.
  const child = (await extraChecks(x)).extraChecks[0].run.id;
  expect((await call(x.a, "GET", `${x.R}/runs/${child}`)).status).toBe(404);
  expect(
    (await call(x.a, "POST", `${x.R}/runs/${child}/cancel`, { requestKey: randomUUID() })).status,
  ).toBe(404);
  // A second attempt of the task suggests two more: the task's envelope is already spent.
  const view = await extraChecks(x);
  const again = await call(
    x.a,
    "POST",
    `${x.R}/tasks/source/runs`,
    { ...x.admitBody, requestKey: randomUUID(), expectedVersion: view.version },
    undefined,
    modern,
  );
  expect(again.status).toBe(202);
  await expect
    .poll(async () => [await decisions(), await settled()], { timeout: 25000 })
    .toEqual([
      [
        ["admitted", null],
        ["admitted", null],
        ["proposed", "SCOPE_EXCEEDED"],
        ["proposed", "SCOPE_EXCEEDED"],
      ],
      true,
    ]);
  // A new plan revision voids the approval the task run ran under: a late suggestion is refused.
  const current = await extraChecks(x);
  const revised = await call(
    x.a,
    "PUT",
    `${x.R}/plan`,
    {
      requestKey: randomUUID(),
      expectedVersion: current.version,
      plan: (() => {
        const plan = extraCheckPlan(settings)();
        return { ...plan, tasks: [{ ...plan.tasks[0], title: "Source révisée" }] };
      })(),
    },
    undefined,
    modern,
  );
  expect(revised.status).toBe(200);
  expect((await revised.json()).request.plan.revision).toBe(2);
  await pool.query(
    `INSERT INTO workflow_extra_checks(id,parent_run_id,ordinal,family,title)
     VALUES($1,$2,9,'unit','Suggestion tardive')`,
    [randomUUID(), current.runs[0].id],
  );
  await expect
    .poll(async () => (await decisions()).at(-1), { timeout: 15000 })
    .toEqual(["proposed", "REVISION_CONFLICT"]);
}, 60000);

it("E10-EXTRA-06 a lapsed approval or a cancelled request refuses a pending check, and nothing runs", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async (input) => ({
    text: input.task.deliverable,
    costCents: 50,
  }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const settings = await testMode(await login(), "auto_within_budget");
  const x = await prepared(extraCheckPlan(settings), fixture.projects.a, modern);
  await expect
    .poll(async () => (await extraChecks(x)).runs.map((r: { state: string }) => r.state), {
      timeout: 25000,
    })
    .toEqual(["simulated"]);
  const parent = (await extraChecks(x)).runs[0].id;
  const late = (ordinal: number) =>
    pool.query(
      `INSERT INTO workflow_extra_checks(id,parent_run_id,ordinal,family,title)
       VALUES($1,$2,$3,'unit','Suggestion tardive')`,
      [randomUUID(), parent, ordinal],
    );
  const decided = async (ordinal: number) =>
    (await extraChecks(x)).extraChecks
      .filter((c: { ordinal: number }) => c.ordinal === ordinal)
      .map((c: { decision: string; reason: string | null; run: unknown }) => [
        c.decision,
        c.reason,
        c.run,
      ]);
  // The only reviewer loses the right: the basis stays, the approval lapses (CRV-03).
  const right = [fixture.projects.a, fixture.identities.b.id, "project.review_plans"];
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
    right,
  );
  try {
    await late(1);
    await expect
      .poll(() => decided(1), { timeout: 15000 })
      .toEqual([["proposed", "DECISION_REQUIRED", null]]);
  } finally {
    await pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      right,
    );
  }
  const cancelled = await call(x.a, "POST", `${x.R}/cancel`, {
    requestKey: randomUUID(),
    expectedVersion: (await extraChecks(x)).version,
  });
  expect(cancelled.status).toBe(200);
  await late(2);
  await expect
    .poll(() => decided(2), { timeout: 15000 })
    .toEqual([["proposed", "REQUEST_CANCELLED", null]]);
  expect(
    (await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [x.r.id])).rowCount,
  ).toBe(1);
  expect(run).toHaveBeenCalledTimes(1);
}, 60000);

it("E10-EXTRA-07 a blocking question or a lost admission right refuses a pending check", async () => {
  const run = vi.fn<RecipeExecutor["run"]>(async (input) => ({
    text: input.task.deliverable,
    costCents: 50,
  }));
  await start({ protocol: RECIPE_EXECUTOR_PROTOCOL, run });
  const settings = await testMode(await login(), "auto_within_budget");
  const x = await prepared(extraCheckPlan(settings), fixture.projects.a, modern);
  await expect
    .poll(async () => (await extraChecks(x)).runs.map((r: { state: string }) => r.state), {
      timeout: 25000,
    })
    .toEqual(["simulated"]);
  const parent = (await extraChecks(x)).runs[0].id;
  const late = async (ordinal: number) => {
    await pool.query(
      `INSERT INTO workflow_extra_checks(id,parent_run_id,ordinal,family,title)
       VALUES($1,$2,$3,'unit','Suggestion tardive')`,
      [randomUUID(), parent, ordinal],
    );
    await expect
      .poll(
        async () =>
          (await extraChecks(x)).extraChecks
            .filter((c: { ordinal: number }) => c.ordinal === ordinal)
            .map((c: { decision: string; reason: string | null; run: unknown }) => [
              c.decision,
              c.reason,
              c.run,
            ]),
        { timeout: 15000 },
      )
      .not.toEqual([["pending", null, null]]);
    return (await extraChecks(x)).extraChecks
      .filter((c: { ordinal: number }) => c.ordinal === ordinal)
      .map((c: { decision: string; reason: string | null }) => [c.decision, c.reason]);
  };
  // A manager asks the reviewer a blocking question about the task after its run.
  const asked = await call(x.a, "POST", `${x.R}/questions`, {
    requestKey: randomUUID(),
    expectedVersion: (await extraChecks(x)).version,
    text: "Le contrôle est-il pertinent ?",
    recipientId: fixture.identities.b.id,
    blocking: true,
    taskKeys: ["source"],
  });
  expect(asked.status).toBe(201);
  expect(await late(1)).toEqual([["proposed", "QUESTION_BLOCKED"]]);
  // The member who admitted the task run loses the admission right.
  const right = [fixture.projects.a, fixture.identities.a.id, "project.admit_recipe"];
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
    right,
  );
  try {
    expect(await late(2)).toEqual([["proposed", "AUTHORIZATION_CHANGED"]]);
  } finally {
    await pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING",
      right,
    );
  }
  expect(
    (await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [x.r.id])).rowCount,
  ).toBe(1);
}, 60000);

it("E10-EXTRA-08 on the pilot (D82), a task run's suggested check runs on its own, on its candidate, within the envelope", async () => {
  const lab = await bridgeLab();
  try {
    const projectId = await lab.project("opencode", 4_500_000);
    const { socketPath } = await lab.serve("e4-go-pilot", [projectId], { extraChecks: true });
    const path = `/api/e1/projects/${projectId}/test-settings`;
    const cookie = await login();
    const current = await (await call(cookie, "GET", path)).json();
    const changed = await call(cookie, "PUT", path, {
      mode: "auto_within_budget",
      expectedRevision: current.revision,
    });
    expect(changed.status).toBe(200);
    const settings = await changed.json();
    const driver = await frameDriver(socketPath);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const x = await prepared(
      () => ({
        format: "e3-plan-v1",
        budgetEur: 4.5,
        testSettings: { mode: settings.mode, revision: settings.revision },
        tasks: [
          {
            ...task("pilot", 4.5),
            extraChecks: { families: ["unit"], maxChecks: 2, maxMinutes: 5, maxCostEur: 1 },
          },
        ],
      }),
      projectId,
      modern,
    );
    const admitted = await call(x.a, "POST", `${x.R}/tasks/pilot/runs`, x.admitBody);
    expect(admitted.status).toBe(202);
    const parentId = (await admitted.json()).run.id as string;
    expect(await driver.start()).toBe(parentId);
    const first = randomUUID();
    expect(await driver.authorize(first)).toBeUndefined();
    await driver.outcome(first, "settled", goUsage);
    // The check waits, pending, until a driver is there to run it: the task run's closes with it.
    await setExecutionDrain(pool, true);
    let drained = true;
    try {
      driver.finish(parentId, "crewmunk-go-pilot-receipt-v1", ["settled"], {
        candidate: { baseSha: "b".repeat(40), diffSha256: "c".repeat(64), files: 1, bytes: 120 },
        extraChecks: [
          { family: "unit", title: "Le bouton répond au clavier" },
          { family: "unit", title: "Le total reste juste" },
          { family: "browser", title: "Hors des familles du plan" },
        ],
      });
      await expect.poll(async () => (await lab.run(parentId)).state, bridgePoll).toBe("completed");
      const checks = await pool.query(
        "SELECT decision FROM workflow_extra_checks WHERE parent_run_id=$1 ORDER BY ordinal",
        [parentId],
      );
      expect(checks.rows).toEqual([{ decision: null }, { decision: null }, { decision: null }]);
      // Undrained but with no driver connected, the pilot worker decides nothing: a check admitted
      // now would fail at its claim.
      await setExecutionDrain(pool, false);
      drained = false;
      await new Promise((resolve) => setTimeout(resolve, 4500));
      expect(
        (
          await pool.query(
            "SELECT decision FROM workflow_extra_checks WHERE parent_run_id=$1 ORDER BY ordinal",
            [parentId],
          )
        ).rows,
      ).toEqual(checks.rows);
      const next = await frameDriver(socketPath);
      // No human POST: the pilot worker admits the check, on the task run's profile and base.
      const start = await next.startFrame();
      expect(start).toMatchObject({
        taskKey: "pilot",
        profileSha256: lab.profiles["e4-go-pilot"],
        gitBaseSha: "b".repeat(40),
        check: { parentRunId: parentId, family: "unit", title: "Le bouton répond au clavier" },
      });
      const childId = String(start.runId);
      // The envelope's 5 minutes bound the check, well inside the pilot lease.
      expect(Number(start.deadline)).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
      expect(Number(start.deadline)).toBeGreaterThan(Date.now() + 4 * 60_000);
      expect(
        (
          await pool.query(
            `SELECT run.budget_reserved_cents,run.execution_mode,job.retry_limit,job.expire_seconds
             FROM workflow_runs run JOIN crewmunk_e3_jobs.job job ON job.id=run.id WHERE run.id=$1`,
            [childId],
          )
        ).rows[0],
        // One delivery, never retried, expiring with the pilot lease (600 s attempt + 120 s).
      ).toEqual({
        budget_reserved_cents: 50,
        execution_mode: "e4-go-pilot",
        retry_limit: 0,
        expire_seconds: 720,
      });
      const second = randomUUID();
      expect(await next.authorize(second)).toBeUndefined();
      await next.outcome(second, "settled", goUsage);
      const test = { baseSha: "d".repeat(40), diffSha256: "e".repeat(64), files: 1, bytes: 80 };
      const result = {
        parentRunId: parentId,
        family: "unit",
        testSha256: test.diffSha256,
        exitCode: 1,
        durationMs: 4200,
        resources: { cpus: 2, memoryMiB: 1024, network: "none" },
      };
      // The second check waits for its own driver, as the first did.
      await setExecutionDrain(pool, true);
      drained = true;
      next.finish(childId, "crewmunk-go-pilot-receipt-v1", ["settled"], {
        candidate: test,
        check: result,
      });
      await expect.poll(async () => (await lab.run(childId)).state, bridgePoll).toBe("completed");
      const last = await frameDriver(socketPath);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await setExecutionDrain(pool, false);
      drained = false;
      const other = await last.startFrame();
      expect(other.check).toEqual({
        parentRunId: parentId,
        family: "unit",
        title: "Le total reste juste",
      });
      // A check run's receipt without its test result is no result: the run fails.
      last.finish(String(other.runId), "crewmunk-go-pilot-receipt-v1", [], { candidate: test });
      await expect
        .poll(async () => (await lab.run(String(other.runId))).state, bridgePoll)
        .toBe("failed");
      const { parentRunId: _parent, family: _family, ...kept } = result;
      expect(
        (await pool.query("SELECT receipt->'check' AS c FROM workflow_runs WHERE id=$1", [childId]))
          .rows[0].c,
      ).toEqual(kept);
      const view = await (await call(x.a, "GET", x.R, undefined, undefined, modern)).json();
      expect(
        view.request.extraChecks.map(
          (c: { decision: string; reason: string | null; run: { state: string } | null }) => [
            c.decision,
            c.reason,
            c.run?.state ?? null,
          ],
        ),
      ).toEqual([
        ["admitted", null, "completed"],
        ["admitted", null, "failed"],
        ["proposed", "SCOPE_EXCEEDED", null],
      ]);
      // The failing test is the check's result, not a failed run: the page says so.
      expect(view.request.extraChecks[0].run.test).toEqual({ exitCode: 1, durationMs: 4200 });
      // The task's own run is the only one the request's runs list.
      expect(view.request.runs.map((r: { id: string }) => r.id)).toEqual([parentId]);
    } finally {
      if (drained) await setExecutionDrain(pool, false);
    }
  } finally {
    await lab.cleanup();
  }
}, 60000);

// D82: a pilot task run on its own envelope, finished with a candidate and one unit suggestion.
async function pilotParentWithSuggestion(
  lab: Awaited<ReturnType<typeof bridgeLab>>,
  serveExtra: Record<string, unknown>,
  extraChecks: {
    families: ("unit" | "integration" | "browser" | "accessibility")[];
    maxChecks: number;
    maxMinutes: number;
    maxCostEur: number;
  },
) {
  const projectId = await lab.project("opencode", 4_500_000);
  const { socketPath } = await lab.serve("e4-go-pilot", [projectId], serveExtra);
  const path = `/api/e1/projects/${projectId}/test-settings`;
  const cookie = await login();
  const current = await (await call(cookie, "GET", path)).json();
  const settings = await (
    await call(cookie, "PUT", path, {
      mode: "auto_within_budget",
      expectedRevision: current.revision,
    })
  ).json();
  const driver = await frameDriver(socketPath);
  await new Promise((resolve) => setTimeout(resolve, 100));
  const x = await prepared(
    () => ({
      format: "e3-plan-v1",
      budgetEur: 4.5,
      testSettings: { mode: settings.mode, revision: settings.revision },
      tasks: [{ ...task("pilot", 4.5), extraChecks }],
    }),
    projectId,
    modern,
  );
  const admitted = await call(x.a, "POST", `${x.R}/tasks/pilot/runs`, x.admitBody);
  expect(admitted.status).toBe(202);
  const parentId = (await admitted.json()).run.id as string;
  expect(await driver.start()).toBe(parentId);
  driver.finish(parentId, "crewmunk-go-pilot-receipt-v1", [], {
    candidate: { baseSha: "b".repeat(40), diffSha256: "c".repeat(64), files: 1, bytes: 120 },
    extraChecks: [{ family: "unit", title: "Le total reste juste" }],
  });
  await expect.poll(async () => (await lab.run(parentId)).state, bridgePoll).toBe("completed");
  // The pilot worker decides checks only while a driver waits, as the launcher's does.
  await frameDriver(socketPath);
  const decisions = async () =>
    (
      await pool.query(
        "SELECT decision,reason FROM workflow_extra_checks WHERE parent_run_id=$1 ORDER BY ordinal",
        [parentId],
      )
    ).rows;
  return { decisions };
}
it("E10-EXTRA-09 on the pilot, a per-check share below one Go call is left to the team", async () => {
  const lab = await bridgeLab();
  try {
    // EUR 0.40 for 2 checks: 20 cents each, below the 25 cents of one call.
    const { decisions } = await pilotParentWithSuggestion(
      lab,
      { extraChecks: true },
      { families: ["unit"], maxChecks: 2, maxMinutes: 5, maxCostEur: 0.4 },
    );
    await expect
      .poll(decisions, bridgePoll)
      .toEqual([{ decision: "proposed", reason: "BUDGET_TOO_SMALL" }]);
  } finally {
    await lab.cleanup();
  }
}, 60000);
it("E10-EXTRA-10 a pilot server without the D82 switch decides no check: it stays pending", async () => {
  const lab = await bridgeLab();
  try {
    const { decisions } = await pilotParentWithSuggestion(
      lab,
      {},
      { families: ["unit"], maxChecks: 2, maxMinutes: 5, maxCostEur: 1 },
    );
    // Two sweeps of the pilot worker, and of the simulation worker, which leaves pilot checks be.
    await new Promise((resolve) => setTimeout(resolve, 4500));
    expect(await decisions()).toEqual([{ decision: null, reason: null }]);
  } finally {
    await lab.cleanup();
  }
}, 60000);
