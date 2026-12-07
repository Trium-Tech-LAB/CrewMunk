// COLLAB18 (CLR-B12, contract 2.5): a suspended task always names the person who acts next, and
// the grant it waits on. Covers a predecessor who is the sole workflow manager
// and a team with no eligible successor, while stopping and once contained, then the named owner
// after each operator grant. Real PostgreSQL, HTTP and queue; held synthetic executor.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const limit = 10_000;

async function within(promise, label) {
  const expired = Symbol(label);
  const value = await Promise.race([promise, wait(limit, expired, { ref: false })]);
  assert.notEqual(value, expired, label);
  return value;
}

async function until(read, matches, label) {
  const end = performance.now() + limit;
  do {
    const value = await read();
    if (matches(value)) return value;
    await wait(25);
  } while (performance.now() < end);
  assert.fail(label);
}

async function exercise(config, pool, clean) {
  const { projects, identities } = await createFixtureE3(config);
  const project = projects.a;
  // a is the only workflow manager and an admitter; b admits and reviews; c only reads.
  const { a: manager, b: admitter, c: reader, accessOnly: administrator } = identities;
  const gates = new Map(
    ["lonely", "sole"].map((key) => [
      key,
      {
        active: Promise.withResolvers(),
        aborted: Promise.withResolvers(),
        release: Promise.withResolvers(),
      },
    ]),
  );
  clean.defer(() => {
    for (const gate of gates.values()) gate.release.resolve();
  });
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      const gate = gates.get(input.task.key);
      signal.addEventListener("abort", () => gate.aborted.resolve(input.runId), { once: true });
      gate.active.resolve(input.runId);
      await gate.release.promise;
      return { text: "A late local output", costCents: 0 };
    },
  };
  const app = buildApp(config, undefined, {
    ...config,
    executor,
    gitReader: createGitHubReader(undefined, async () => assert.fail("Loopback fixture only")),
  });
  clean.defer(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  async function json(cookie, method, path, status, body) {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(limit),
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return { result, response };
  }
  const call = async (...args) => (await json(...args)).result;
  async function login({ id, email, password }) {
    const { result, response } = await json(undefined, "POST", "/api/e1/login", 200, {
      email,
      password,
    });
    assert.equal(result.user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const [a, b, c] = await Promise.all([manager, admitter, reader].map(login));
  const workflow = `/api/e3/projects/${project}`;
  const { preview } = await call(a, "POST", `${workflow}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Name who resolves a suspended task",
      objective: "Never leave a suspended task without a next actor or a visible reason",
      result: "A named owner or an explicit operator-grant wait",
      criteria: ["The view names the resolution owner while stopping and once contained"],
      impacts: "",
    },
  });
  await call(a, "POST", `${workflow}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  let { request } = await call(a, "POST", `${workflow}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const path = `${workflow}/requests/${request.id}`;
  async function change(cookie, method, route, status, fields) {
    ({ request } = await call(cookie, method, `${path}/${route}`, status, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...fields,
    }));
  }
  await change(a, "PUT", "triage", 200, { channel: "application", risk: "low", priority: 3 });
  // D16: e, a manager who does not write the plan, sets its rule.
  const ruleManager = await login(identities.e);
  await asRuleManager(pool, projects.a, identities.e.id, () =>
    change(ruleManager, "PUT", "decision-rule", 200, {
      rule: {
        mode: "named",
        reviewerIds: [admitter.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await change(a, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      tasks: ["lonely", "sole"].map((key) => ({
        key,
        title: key,
        deliverable: "A local simulation",
        criteria: ["Suspend on authority change"],
        dependencies: [],
      })),
    },
  });
  async function approve() {
    request = (await call(b, "GET", path, 200)).request;
    await change(b, "POST", "decisions", 201, {
      basisHash: request.approvalBasisHash,
      choice: "approve",
      comment: "Approve the bounded local simulation",
    });
  }
  async function admit(cookie, key) {
    const { request: view } = await call(cookie, "GET", path, 200);
    return (
      await call(cookie, "POST", `${path}/tasks/${key}/runs`, 202, {
        requestKey: randomUUID(),
        expectedVersion: view.version,
        planRevision: view.plan.revision,
        basisHash: view.approvalBasisHash,
      })
    ).run.id;
  }
  const revokeAdmission = (user) =>
    pool.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
      [project, user.id],
    );
  const operatorGrant = (user, capability) =>
    pool.query("INSERT INTO project_capabilities VALUES ($1,$2,$3)", [
      project,
      user.id,
      capability,
    ]);
  const view = (key) => call(c, "GET", `${path}/tasks/${key}/handover`, 200);
  const owner = ({ status, resolutionOwnerId, waitingOn }) => ({
    status,
    resolutionOwnerId,
    waitingOn,
  });
  async function suspend(cookie, key, user) {
    const gate = gates.get(key);
    const runId = await admit(cookie, key);
    assert.equal(await within(gate.active.promise, `${key} did not start`), runId);
    assert.equal((await revokeAdmission(user)).rowCount, 1);
    assert.equal(await within(gate.aborted.promise, `${key} was not stopped`), runId);
    const stopping = await until(
      () => view(key),
      (current) => current.status === "awaiting_stop",
      `${key} did not wait for its stop`,
    );
    gate.release.resolve();
    const contained = await until(
      () => view(key),
      (current) => current.status === "awaiting_assignment",
      `${key} did not wait for an assignment`,
    );
    assert.deepEqual(contained.predecessor, { id: runId, actorId: user.id });
    return { stopping, contained };
  }

  // 1. No eligible successor: the only other admitter is the predecessor. The manager stays named.
  await approve();
  const lonely = await suspend(b, "lonely", admitter);
  const noSuccessor = {
    resolutionOwnerId: manager.id,
    waitingOn: "successor_grant",
  };
  assert.deepEqual(
    owner(lonely.stopping),
    { status: "awaiting_stop", ...noSuccessor },
    "HANDOVER-OWNER-01 a stopping task with no eligible successor hid its owner or reason",
  );
  assert.deepEqual(
    owner(lonely.contained),
    { status: "awaiting_assignment", ...noSuccessor },
    "HANDOVER-OWNER-01 a task with no eligible successor hid its owner or reason",
  );

  // 2. The predecessor is the sole workflow manager: nobody may assign, so it waits on a grant by
  // the access administrator, who is named (CI-11, D2).
  // CI-04 re-review: withdrawing the reviewer's project.admit_recipe, a right its review does not
  // rest on, leaves the approval current, so no second vote is needed.
  request = (await call(b, "GET", path, 200)).request;
  assert.deepEqual(
    request.decisions.map(({ invalidated }) => invalidated),
    [false],
    "MATERIAL-07 withdrawing the reviewer's admission right voided their vote",
  );
  const sole = await suspend(a, "sole", manager);
  const noManager = { resolutionOwnerId: administrator.id, waitingOn: "manager_grant" };
  assert.deepEqual(
    owner(sole.stopping),
    { status: "awaiting_stop", ...noManager },
    "HANDOVER-OWNER-02 a stopping sole-manager task did not wait on a manager grant",
  );
  assert.deepEqual(
    owner(sole.contained),
    { status: "awaiting_assignment", ...noManager },
    "HANDOVER-OWNER-02 a sole-manager task did not wait on a manager grant",
  );
  assert.equal(sole.contained.canAssign, false);

  // 3. Each operator grant names the person who can now resolve the task.
  await operatorGrant(reader, "project.admit_recipe");
  assert.deepEqual(
    owner(await view("lonely")),
    { status: "awaiting_assignment", resolutionOwnerId: manager.id, waitingOn: "workflow_manager" },
    "HANDOVER-OWNER-03 an eligible successor did not hand the task to its manager",
  );
  assert.deepEqual(owner(await view("sole")), { status: "awaiting_assignment", ...noManager });
  await operatorGrant(administrator, "project.manage_workflow");
  assert.deepEqual(
    owner(await view("sole")),
    {
      status: "awaiting_assignment",
      resolutionOwnerId: administrator.id,
      waitingOn: "workflow_manager",
    },
    "HANDOVER-OWNER-03 a new manager was not named for the sole-manager task",
  );

  return {
    level: "LOCAL",
    case: "COLLAB18",
    transport: "real PostgreSQL, HTTP and queue; held synthetic executor",
    observed: {
      noEligibleSuccessor: { owner: "workflow manager", waitingOn: "successor_grant" },
      soleManagerPredecessor: { owner: "access administrator", waitingOn: "manager_grant" },
      ownerShownWhileAwaitingStop: true,
      ownerNamedAfterEachOperatorGrant: true,
      externalCalls: 0,
    },
  };
}

console.log(JSON.stringify(await runForgeLab("handover-owner", exercise), null, 2));
