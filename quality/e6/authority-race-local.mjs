// COLLAB07 (CLR-B5, CLR-B13): approval, admission and dispatch race a reviewer's capability
// removal, validator replacement, the admitter's capability or membership removal, and a budget
// cap or binding withdrawal. One side is held inside its transaction with the project lock (or
// the cap or binding row lock) held, the other is observed waiting in PostgreSQL, then released,
// in both commit orders. Capability withdrawals use the access administrator's capability
// command (D2); the budget cap and binding withdrawals use the operator SQL path, as no API exists.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { AccessControl } from "../../apps/api/dist/access.js";
import { buildApp } from "../../apps/api/dist/app.js";
import { setExecutionDrain } from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { WorkflowWorker, deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { WORKFLOW_QUEUE, WORKFLOW_QUEUE_SCHEMA } from "../../packages/domain/dist/index.js";
import { runForgeLab } from "../e5/forge-lab.mjs";

const limit = 10_000;
const lateCostCents = 30;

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

const barrier = () => ({ held: Promise.withResolvers(), release: Promise.withResolvers() });
const pidOf = async (client) => (await client.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;

async function exercise(config, pool, clean) {
  const { projects, identities, organizationId } = await createFixtureE3(config);
  const p = projects.a;
  const { a, b, c, e, accessOnly } = identities;
  const [orgCap, projectCap, accountCap, account, binding] = Array.from({ length: 5 }, () =>
    randomUUID(),
  );
  await setExecutionDrain(pool, true);
  await pool.query(
    `INSERT INTO workflow_budget_caps(id,scope,scope_id,limit_micros)
     VALUES ($1,'organization',$2,100000000),($3,'project',$4,100000000),($5,'account',$6,100000000)`,
    [orgCap, organizationId, projectCap, p, accountCap, account],
  );
  await pool.query(
    `INSERT INTO workflow_budget_bindings(id,project_id,organization_cap_id,project_cap_id,account_cap_id)
     VALUES ($1,$2,$3,$4,$5)`,
    [binding, p, orgCap, projectCap, accountCap],
  );
  await setExecutionDrain(pool, false);
  // A authors without delegated admission; C admits; B reviews; E can replace B as validator.
  const grant = (user, capability) =>
    pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [
      p,
      user.id,
      capability,
    ]);
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.admit_recipe'",
    [p, a.id],
  );
  await grant(c, "project.admit_recipe");
  await grant(e, "project.review_plans");
  // D16: E, a workflow manager who did not author the plans, replaces their validator.
  await grant(e, "project.manage_workflow");

  // HTTP barrier: hold a request inside its transaction after its final authority check.
  const httpHolds = new Map();
  const requireCurrentSession = AccessControl.prototype.requireCurrentSession;
  AccessControl.prototype.requireCurrentSession = async function (client, identity, options) {
    const result = await requireCurrentSession.call(this, client, identity, options);
    const hold = httpHolds.get(identity.user.id);
    if (hold && hold.final === Boolean(options?.lockUntilCommit)) {
      httpHolds.delete(identity.user.id);
      hold.held.resolve(await pidOf(client));
      await hold.release.promise;
    }
    return result;
  };
  function holdHttp(user, final = true) {
    const hold = { final, ...barrier() };
    httpHolds.set(user.id, hold);
    clean.defer(() => hold.release.resolve());
    return hold;
  }
  // Worker barrier: hold the next new run inside its intent or its dispatch transaction.
  let workerHold;
  const claimContext = WorkflowWorker.prototype.claimContext;
  WorkflowWorker.prototype.claimContext = async function (client, run, ...rest) {
    const input = await claimContext.call(this, client, run, ...rest);
    const hold = workerHold;
    const phase =
      run.local_dispatch_generation == null
        ? "intent"
        : run.local_stopped_at == null
          ? "dispatch"
          : "result";
    if (hold && input && !hold.known.has(run.id) && phase === hold.phase) {
      workerHold = undefined;
      hold.held.resolve(await pidOf(client));
      await hold.release.promise;
    }
    return input;
  };
  async function holdWorker(phase) {
    const { rows } = await pool.query("SELECT id FROM workflow_runs");
    workerHold = { phase, known: new Set(rows.map((row) => row.id)), ...barrier() };
    clean.defer(() => workerHold?.release.resolve());
    return workerHold;
  }
  clean.defer(() => {
    AccessControl.prototype.requireCurrentSession = requireCurrentSession;
    WorkflowWorker.prototype.claimContext = claimContext;
  });

  const calls = [];
  const dispatched = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      calls.push({ task: input.task.key, id: input.runId });
      if (input.task.key !== "dispatch-first") return deterministicExecutor.run(input, signal);
      dispatched.resolve(input.runId);
      if (!signal.aborted)
        await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      aborted.resolve();
      return { text: "A late local output", costCents: lateCostCents };
    },
  };
  const app = buildApp(config, undefined, {
    ...config,
    executor,
    gitReader: createGitHubReader(undefined, async () => assert.fail("Loopback fixture only")),
  });
  clean.defer(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });

  async function send(cookie, method, path, body) {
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
    return { status: response.status, body: await response.json(), response };
  }
  async function expect(pending, status, code, label = "") {
    const { status: actual, body } = await pending;
    assert.equal(actual, status, `${label} ${JSON.stringify(body)}`);
    if (code) assert.equal(body.error?.code, code, label);
    return body;
  }
  const json = (cookie, method, path, status, body) =>
    expect(send(cookie, method, path, body), status);
  async function login(person) {
    const { body, response } = await send(undefined, "POST", "/api/e1/login", {
      email: person.email,
      password: person.password,
    });
    assert.equal(body.user.id, person.id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  const [author, reviewer, admitter, manager, ruleManager] = await Promise.all(
    [a, b, c, accessOnly, e].map(login),
  );
  const project = `/api/e3/projects/${p}`;
  const read = async (path) => (await json(author, "GET", path, 200)).request;
  const rule = (reviewerId) => ({
    mode: "named",
    reviewerIds: [reviewerId],
    businessReviewerIds: [],
    technicalReviewerIds: [],
    independent: true,
  });
  async function prepare(title, tasks, vote = true) {
    const { preview } = await json(author, "POST", `${project}/submission-previews`, 201, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title,
        objective: "Serialize authority changes with controlled transitions",
        result: "An auditable order with no stale authority",
        criteria: ["Use only the authority current at commit"],
        impacts: "",
      },
    });
    await json(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, 200, {
      sha256: preview.sha256,
    });
    let { request } = await json(author, "POST", `${project}/requests`, 201, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    const path = `${project}/requests/${request.id}`;
    const change = async (cookie, method, route, status, fields) => {
      ({ request } = await json(cookie, method, `${path}/${route}`, status, {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        ...fields,
      }));
    };
    await change(author, "PUT", "triage", 200, {
      channel: "application",
      risk: "low",
      priority: 2,
    });
    // D16: E, a manager who does not write the plan, sets its rule.
    await change(ruleManager, "PUT", "decision-rule", 200, { rule: rule(b.id) });
    await change(author, "PUT", "plan", 200, {
      plan: {
        format: "e3-plan-v1",
        budgetEur: tasks.length,
        tasks: tasks.map((key) => ({
          key,
          title: key,
          deliverable: "A local simulation",
          criteria: ["Run only under current authority"],
          dependencies: [],
          maxCostEur: 1,
        })),
      },
    });
    if (vote) await change(reviewer, "POST", "decisions", 201, approval(request));
    return { path, id: request.id };
  }
  const approval = (view) => ({
    requestKey: randomUUID(),
    basisHash: view.approvalBasisHash,
    choice: "approve",
    comment: "Approve under the current rule",
  });
  const admission = (view) => ({
    requestKey: randomUUID(),
    expectedVersion: view.version,
    planRevision: view.plan.revision,
    basisHash: view.approvalBasisHash,
  });
  const admit = async (path, task, view) =>
    send(admitter, "POST", `${path}/tasks/${task}/runs`, admission(view ?? (await read(path))));

  // A direct SQL session that holds its withdrawal open until the recipe commits it.
  async function operator() {
    const client = await pool.connect();
    let released = false;
    const release = () => {
      if (!released) client.release();
      released = true;
    };
    clean.defer(release);
    await client.query("BEGIN");
    const pid = await pidOf(client);
    return {
      pid,
      run: (text, values) => client.query(text, values),
      commit: () => client.query("COMMIT").finally(release),
    };
  }
  // D2: one right changes through the access administrator's capability command. Its expected
  // version is read before any hold, since the listing waits on a held project lock.
  const access = `/api/e1/projects/${p}`;
  const versionOf = async (user) =>
    (await json(manager, "GET", `${access}/capability-grants`, 200)).members.find(
      (member) => member.userId === user.id,
    ).version;
  const capabilityCommand = (user, action, capability, expectedVersion) =>
    send(manager, "POST", `${access}/members/${user.id}/capabilities`, {
      commandId: randomUUID(),
      action,
      capability,
      expectedVersion,
    });
  const changeCapability = async (user, action, capability) =>
    expect(capabilityCommand(user, action, capability, await versionOf(user)), 200);
  async function blockedBy(holder, pattern, label) {
    const end = performance.now() + 3000;
    do {
      const { rows } = await pool.query(
        `SELECT EXISTS (SELECT FROM pg_stat_activity
           WHERE datname=current_database() AND wait_event_type='Lock'
             AND $1::int=ANY(pg_blocking_pids(pid)) AND ltrim(query) ILIKE $2) AS blocked`,
        [holder, pattern],
      );
      if (rows[0].blocked) return true;
      await wait(20);
    } while (performance.now() < end);
    assert.fail(`AUTHORITY-RACE-00 PostgreSQL did not observe ${label}`);
  }
  const projectLock = "select id from projects where id=$1 for update%";
  async function run(id) {
    const {
      rows: [row],
    } = await pool.query(
      `SELECT run.state,run.reason,run.receipt IS NOT NULL AS receipt,
              run.local_dispatch_generation IS NOT NULL AS dispatched,
              run.local_stopped_at IS NOT NULL AS stopped,run.local_executor_called AS executor,
              run.budget_spent_cents AS spent,
              EXISTS(SELECT FROM workflow_reservations WHERE run_id=run.id) AS slot,
              (SELECT state FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE name=$2 AND id=run.id) AS job
       FROM workflow_runs run WHERE run.id=$1`,
      [id, WORKFLOW_QUEUE],
    );
    return row;
  }
  const settled = (id) =>
    until(
      () => run(id),
      (row) =>
        !["queued", "running"].includes(row.state) &&
        (!row.dispatched || row.stopped) &&
        !row.slot &&
        !["created", "retry", "active"].includes(row.job),
      `Run ${id} did not settle`,
    );
  const runs = async (requestId, task) =>
    (
      await pool.query(
        "SELECT count(*)::int AS n FROM workflow_runs WHERE request_id=$1 AND task_key=$2",
        [requestId, task],
      )
    ).rows[0].n;
  const callsFor = (id) => calls.filter((entry) => entry.id === id).length;
  const order = {};

  // 1. Approval races the reviewer's capability removal (validator mandate withdrawal).
  {
    const voted = await prepare("Approval before withdrawal", ["work"], false);
    const view = await read(voted.path);
    const reviewerVersion = await versionOf(b);
    const hold = holdHttp(b);
    const vote = send(reviewer, "POST", `${voted.path}/decisions`, {
      ...approval(view),
      expectedVersion: view.version,
    });
    const pid = await within(hold.held.promise, "The approval did not reach its final check");
    const removal = capabilityCommand(b, "revoke", "project.review_plans", reviewerVersion);
    await blockedBy(pid, projectLock, "the withdrawal behind the vote");
    hold.release.resolve();
    await expect(vote, 201, undefined, "approval-first");
    await expect(removal, 200, undefined, "withdrawal after the vote");
    const { rows } = await pool.query(
      "SELECT actor_id,invalidated_at FROM workflow_decisions WHERE request_id=$1",
      [voted.id],
    );
    assert.deepEqual(rows, [{ actor_id: b.id, invalidated_at: null }]);
    const after = await read(voted.path);
    const stale = await expect(
      admit(voted.path, "work", after),
      422,
      "DECISION_REQUIRED",
      "AUTHORITY-RACE-01 a withdrawn reviewer's vote admitted work",
    );
    assert.equal(await runs(voted.id, "work"), 0, "AUTHORITY-RACE-01 a run was created");
    await changeCapability(b, "grant", "project.review_plans");
    // A re-grant opens a new authority generation; it does not revive the vote cast under the old one.
    const regranted = await expect(
      admit(voted.path, "work"),
      422,
      "DECISION_REQUIRED",
      "AUTHORITY-RACE-01 a re-granted reviewer's old vote admitted work",
    );
    assert.equal(await runs(voted.id, "work"), 0, "AUTHORITY-RACE-01 a run was created");
    order.approvalFirst = {
      vote: 201,
      removalWaited: true,
      admission: stale.error.code,
      afterRegrant: regranted.error.code,
    };

    const refused = await prepare("Withdrawal before approval", ["work"], false);
    const fresh = await read(refused.path);
    const regrantedVersion = await versionOf(b);
    const first = holdHttp(accessOnly, false);
    const withdrawal = capabilityCommand(b, "revoke", "project.review_plans", regrantedVersion);
    const firstPid = await within(first.held.promise, "The withdrawal was not held");
    const late = send(reviewer, "POST", `${refused.path}/decisions`, {
      ...approval(fresh),
      expectedVersion: fresh.version,
    });
    await blockedBy(firstPid, projectLock, "the vote behind the withdrawal");
    first.release.resolve();
    await expect(withdrawal, 200, undefined, "withdrawal-first");
    const denied = await expect(
      late,
      403,
      undefined,
      "AUTHORITY-RACE-02 a withdrawn reviewer voted",
    );
    const { rows: none } = await pool.query(
      "SELECT 1 FROM workflow_decisions WHERE request_id=$1",
      [refused.id],
    );
    assert.equal(none.length, 0, "AUTHORITY-RACE-02 the late vote was recorded");
    order.withdrawalFirst = { voteWaited: true, vote: denied.error.code };
    await changeCapability(b, "grant", "project.review_plans");
  }

  // 2. Admission races the replacement of the named validator B by E.
  {
    const replaced = await prepare("Admission before replacement", ["admitted", "later"]);
    const view = await read(replaced.path);
    const hold = holdHttp(c);
    const admitted = admit(replaced.path, "admitted", view);
    const pid = await within(hold.held.promise, "The admission did not reach its final check");
    const replacement = send(ruleManager, "PUT", `${replaced.path}/decision-rule`, {
      requestKey: randomUUID(),
      // The replacement names the version the admission commits, so only the run can refuse it.
      expectedVersion: view.version + 1,
      rule: rule(e.id),
    });
    await blockedBy(pid, projectLock, "the replacement behind the admission");
    hold.release.resolve();
    const { run: inFlight, requestVersion } = await expect(admitted, 202, undefined, "admission");
    assert.equal(requestVersion, view.version + 1);
    // The replacement serializes after the admission and is refused while the run is in flight.
    await expect(
      replacement,
      409,
      "CAPACITY_BUSY",
      "AUTHORITY-RACE-03 a validator was replaced under an in-flight run",
    );
    const result = await settled(inFlight.id);
    assert.deepEqual(
      { state: result.state, receipt: result.receipt },
      { state: "simulated", receipt: true },
      "AUTHORITY-RACE-03 the in-flight result lost its admitted rule",
    );
    const before = await read(replaced.path);
    await json(ruleManager, "PUT", `${replaced.path}/decision-rule`, 200, {
      requestKey: randomUUID(),
      expectedVersion: before.version,
      rule: rule(e.id),
    });
    const after = await read(replaced.path);
    assert.notEqual(after.approvalBasisHash, before.approvalBasisHash);
    const oldApproval = await expect(
      admit(replaced.path, "later", { ...after, approvalBasisHash: before.approvalBasisHash }),
      409,
      "REVISION_CONFLICT",
      "AUTHORITY-RACE-04 an approval under the replaced rule admitted new work",
    );
    const noApproval = await expect(admit(replaced.path, "later", after), 422, "DECISION_REQUIRED");
    assert.equal(await runs(replaced.id, "later"), 0, "AUTHORITY-RACE-04 a run was created");
    order.admissionThenReplacement = {
      admission: 202,
      replacementWaited: true,
      replacementWhileInFlight: "CAPACITY_BUSY",
      result: result.state,
      oldApproval: oldApproval.error.code,
      newRuleWithoutVote: noApproval.error.code,
    };

    const first = await prepare("Replacement before admission", ["work"]);
    const stale = await read(first.path);
    const ruleHold = holdHttp(e);
    const replacing = send(ruleManager, "PUT", `${first.path}/decision-rule`, {
      requestKey: randomUUID(),
      expectedVersion: stale.version,
      rule: rule(e.id),
    });
    const rulePid = await within(ruleHold.held.promise, "The replacement was not held");
    const late = admit(first.path, "work", stale);
    await blockedBy(rulePid, projectLock, "the admission behind the replacement");
    ruleHold.release.resolve();
    await expect(replacing, 200, undefined, "replacement-first");
    const refused = await expect(late, 409, undefined, "AUTHORITY-RACE-05 a stale admission ran");
    assert.equal(await runs(first.id, "work"), 0, "AUTHORITY-RACE-05 a run was created");
    order.replacementThenAdmission = { admissionWaited: true, admission: refused.error.code };
  }

  const shared = await prepare("Admitter and budget withdrawal", [
    "cap-admission-first",
    "cap-withdrawal-first",
    "member-admission-first",
    "member-removal-first",
    "dispatch-first",
    "intent-first",
    "cap-disabled",
    "binding-revoked",
  ]);
  const restoreAdmitter = async () => {
    await pool.query(
      "INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2) ON CONFLICT DO NOTHING",
      [p, c.id],
    );
    for (const capability of [
      "project.read",
      "project.submit_requests",
      "project.accept_candidate",
      "project.admit_recipe",
    ])
      await grant(c, capability);
  };
  // Admission commits first; the withdrawal then commits before the worker can claim the run.
  async function admissionFirst(task, withdrawal, pattern) {
    const hold = holdHttp(c);
    const admitted = admit(shared.path, task);
    const pid = await within(hold.held.promise, `${task}: the admission was not held`);
    const change = await withdrawal();
    await blockedBy(pid, pattern, `${task}: the withdrawal behind the admission`);
    hold.release.resolve();
    const { run: queued } = await expect(admitted, 202, undefined, task);
    await change.done();
    return { id: queued.id, ...(await settled(queued.id)) };
  }
  // The command waits on the project lock that the held side holds.
  function commandWithdrawal(user, capability, expectedVersion) {
    const pending = capabilityCommand(user, "revoke", capability, expectedVersion);
    return { done: async () => expect(pending, 200, undefined, `revoke ${capability}`) };
  }
  async function sqlWithdrawal(text, values) {
    const sql = await operator();
    const pending = sql.run(text, values);
    return {
      async done() {
        await pending;
        await sql.commit();
      },
    };
  }

  // 3. Admission races removal of the admitter's project.admit_recipe.
  const admitterVersion = await versionOf(c);
  const capFirst = await admissionFirst(
    "cap-admission-first",
    async () => commandWithdrawal(c, "project.admit_recipe", admitterVersion),
    projectLock,
  );
  assert.deepEqual(
    { state: capFirst.state, reason: capFirst.reason, calls: callsFor(capFirst.id) },
    { state: "failed", reason: "AUTHORIZATION_CHANGED", calls: 0 },
    "AUTHORITY-RACE-06 a run admitted before the withdrawal was claimed with stale authority",
  );
  await restoreAdmitter();
  {
    const version = await versionOf(c);
    const first = holdHttp(accessOnly, false);
    const withdrawal = capabilityCommand(c, "revoke", "project.admit_recipe", version);
    const pid = await within(first.held.promise, "The withdrawal was not held");
    const late = admit(shared.path, "cap-withdrawal-first");
    await blockedBy(pid, projectLock, "the admission behind the withdrawal");
    first.release.resolve();
    await expect(withdrawal, 200, undefined, "withdrawal-first");
    const denied = await expect(late, 403, undefined, "AUTHORITY-RACE-07 a withdrawn admitter ran");
    assert.equal(await runs(shared.id, "cap-withdrawal-first"), 0);
    order.capability = {
      admissionFirst: `202 then ${capFirst.reason} at claim`,
      withdrawalFirst: denied.error.code,
    };
  }
  await restoreAdmitter();

  // 4. Admission races the admitter's membership removal through the access API.
  const memberFirst = await admissionFirst(
    "member-admission-first",
    async () => {
      const removal = send(manager, "DELETE", `/api/e1/projects/${p}/members/${c.id}`);
      return { done: async () => assert.equal((await expect(removal, 200)).removed, true) };
    },
    projectLock,
  );
  assert.deepEqual(
    { state: memberFirst.state, reason: memberFirst.reason, calls: callsFor(memberFirst.id) },
    { state: "failed", reason: "AUTHORIZATION_CHANGED", calls: 0 },
    "AUTHORITY-RACE-08 a removed member's admitted run was claimed",
  );
  await restoreAdmitter();
  {
    const hold = holdHttp(accessOnly, false);
    const removal = send(manager, "DELETE", `/api/e1/projects/${p}/members/${c.id}`);
    const pid = await within(hold.held.promise, "The removal was not held");
    const late = admit(shared.path, "member-removal-first");
    await blockedBy(pid, projectLock, "the admission behind the removal");
    hold.release.resolve();
    assert.equal((await expect(removal, 200)).removed, true);
    const denied = await expect(late, 404, undefined, "AUTHORITY-RACE-09 a removed member ran");
    assert.equal(await runs(shared.id, "member-removal-first"), 0);
    order.membership = {
      admissionFirst: `202 then ${memberFirst.reason} at claim`,
      removalFirst: denied.error.code,
    };
  }
  await restoreAdmitter();

  // 5. Dispatch races the admitter's capability removal on both sides of the dispatch commit.
  {
    const dispatchVersion = await versionOf(c);
    const hold = await holdWorker("dispatch");
    const { run: queued } = await expect(admit(shared.path, "dispatch-first"), 202);
    const pid = await within(hold.held.promise, "The dispatch was not held");
    const change = commandWithdrawal(c, "project.admit_recipe", dispatchVersion);
    await blockedBy(pid, projectLock, "the withdrawal behind dispatch");
    hold.release.resolve();
    assert.equal(await within(dispatched.promise, "The held dispatch did not run"), queued.id);
    await change.done();
    await within(aborted.promise, "AUTHORITY-RACE-10 the revoked dispatch was not stopped");
    const stopped = await settled(queued.id);
    assert.deepEqual(
      {
        state: stopped.state,
        reason: stopped.reason,
        receipt: stopped.receipt,
        dispatched: stopped.dispatched,
        executor: stopped.executor,
        spent: stopped.spent,
        calls: callsFor(queued.id),
      },
      {
        state: "failed",
        reason: "AUTHORIZATION_CHANGED",
        receipt: false,
        dispatched: true,
        executor: true,
        spent: lateCostCents,
        calls: 1,
      },
      "AUTHORITY-RACE-10 already-dispatched work was not classified with its observed cost",
    );
    await restoreAdmitter();

    const intentVersion = await versionOf(c);
    const intent = await holdWorker("intent");
    const { run: pinned } = await expect(admit(shared.path, "intent-first"), 202);
    const intentPid = await within(intent.held.promise, "The intent was not held");
    // The command is held once it owns the project lock, before its write, until the dispatch waits.
    const withdrawalHold = holdHttp(accessOnly, false);
    const removal = capabilityCommand(c, "revoke", "project.admit_recipe", intentVersion);
    await blockedBy(intentPid, projectLock, "the withdrawal behind intent");
    intent.release.resolve();
    const removalPid = await within(withdrawalHold.held.promise, "The withdrawal was not held");
    await blockedBy(removalPid, projectLock, "the dispatch behind the withdrawal");
    withdrawalHold.release.resolve();
    await expect(removal, 200, undefined, "withdrawal behind intent");
    const denied = await settled(pinned.id);
    assert.deepEqual(
      {
        state: denied.state,
        reason: denied.reason,
        dispatched: denied.dispatched,
        executor: denied.executor,
        spent: denied.spent,
        calls: callsFor(pinned.id),
      },
      {
        state: "failed",
        reason: "AUTHORIZATION_CHANGED",
        dispatched: true,
        executor: false,
        spent: 0,
        calls: 0,
      },
      "AUTHORITY-RACE-11 a dispatch ran after the withdrawal committed",
    );
    order.dispatch = {
      dispatchFirst: { withdrawalWaited: true, executorCalls: 1, lateCostCents, receipt: null },
      withdrawalFirst: { intentCommitted: true, dispatchWaited: true, executorCalls: 0, spent: 0 },
    };
  }
  await restoreAdmitter();

  // 6. The budget authority changes between admission and claim (CLR-B13 worker path).
  const disabled = await admissionFirst(
    "cap-disabled",
    () => sqlWithdrawal("UPDATE workflow_budget_caps SET enabled=false WHERE id=$1", [projectCap]),
    "update workflow_budget_caps%",
  );
  assert.deepEqual(
    { state: disabled.state, reason: disabled.reason, calls: callsFor(disabled.id) },
    { state: "failed", reason: "CONTEXT_CHANGED", calls: 0 },
    "BUDGET-CLAIM-01 a run was claimed after its project cap was disabled",
  );
  await setExecutionDrain(pool, true);
  await pool.query("UPDATE workflow_budget_caps SET enabled=true WHERE id=$1", [projectCap]);
  await setExecutionDrain(pool, false);
  const revoked = await admissionFirst(
    "binding-revoked",
    () =>
      sqlWithdrawal(
        "UPDATE workflow_budget_bindings SET revoked_at=clock_timestamp() WHERE id=$1",
        [binding],
      ),
    "update workflow_budget_bindings%",
  );
  assert.deepEqual(
    { state: revoked.state, reason: revoked.reason, calls: callsFor(revoked.id) },
    { state: "failed", reason: "CONTEXT_CHANGED", calls: 0 },
    "BUDGET-CLAIM-02 a run was claimed after its budget binding was revoked",
  );
  order.budget = { capDisabled: disabled.reason, bindingRevoked: revoked.reason };

  return {
    scope: "LOCAL/SYNTHETIC",
    case: "COLLAB07",
    infrastructure: "Disposable PostgreSQL, real pg-boss, one in-process worker",
    serialization:
      "The project row lock (taken by every workflow command, every worker transaction and the authority-generation trigger) or the cap or binding row lock",
    order,
    limits:
      "Capability withdrawals use the D2 capability command. Cap and binding withdrawals use direct SQL, as no API changes them; restoring the admitter's membership and rights between races also uses SQL setup.",
  };
}

console.log(JSON.stringify(await runForgeLab("authority-race", exercise), null, 2));
