import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { registerE1 } from "../../apps/api/dist/e1.js";
import { registerE6Stream } from "../../apps/api/dist/e6-stream.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { registerWorkflow } from "../../apps/api/dist/workflow/index.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { registerWorkshop } from "../../apps/api/dist/workshop/index.js";
import Fastify from "../../apps/api/node_modules/fastify/fastify.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

function streamFrames(response) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /^text\/event-stream/);
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  return async () => {
    while (!buffer.includes("\n\n")) {
      const item = await reader.read();
      if (item.done) return null;
      buffer += decoder.decode(item.value, { stream: true });
    }
    const end = buffer.indexOf("\n\n");
    const frame = buffer.slice(0, end);
    buffer = buffer.slice(end + 2);
    return frame;
  };
}

async function exercise(config, pool, clean) {
  const { projects, identities } = await createFixtureE3(config);
  const project = projects.a;
  assert.equal(new Set([identities.a.id, identities.b.id, identities.accessOnly.id]).size, 3);
  await pool.query(
    "INSERT INTO project_capabilities(project_id,user_id,capability) VALUES($1,$2,'project.manage_workflow')",
    [project, identities.accessOnly.id],
  );
  const dispatched = [];
  const held = Promise.withResolvers();
  const finish = Promise.withResolvers();
  let heldOnce = false;
  const privateTitle = "Only the departing member can read this workshop title";
  const privateText = "Unselected author-only continuation notes";
  const lateText = "Late simulated result that must never acquire a receipt";
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      const rendered = JSON.stringify(input);
      for (const text of [privateTitle, privateText]) assert.equal(rendered.includes(text), false);
      dispatched.push({ id: input.runId, task: input.task.key });
      if (input.task.key === "continue" && !heldOnce) {
        heldOnce = true;
        held.resolve(input.runId);
        await finish.promise;
        return { costCents: 0, text: lateText };
      }
      return deterministicExecutor.run(input, signal);
    },
  };
  let app;
  let origin;
  async function stop() {
    const current = app;
    app = undefined;
    await current?.close();
  }
  clean.defer(stop);
  clean.defer(() => finish.resolve());
  const abort = new AbortController();
  clean.defer(() => abort.abort());
  async function start() {
    app = Fastify({ forceCloseConnections: true });
    const services = createApplicationServices(config);
    const workshop = registerWorkshop(app, services, {
      artifactRoot: join(config.artifactRoot, "e2"),
      simulationOnly: true,
    });
    const workflow = registerWorkflow(app, services, {
      ...config,
      executor,
      gitReader: createGitHubReader(undefined, async () => {
        assert.fail("The continuity fixture must remain local");
      }),
    });
    registerE1(app, services, config);
    registerE6Stream(app, services);
    app.addHook("onClose", async () => {
      try {
        await workflow.close();
        await workshop.close();
      } finally {
        await services.pool.end();
      }
    });
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
  }
  await start();

  function call(cookie, method, path, body, headers = {}) {
    return fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.any([abort.signal, AbortSignal.timeout(12000)]),
    });
  }
  async function read(response, status, code) {
    const data = await response.json();
    assert.equal(response.status, status, data.error?.code);
    if (code) assert.equal(data.error?.code, code);
    return data;
  }
  const json = async (cookie, method, path, status, body, code) =>
    read(await call(cookie, method, path, body), status, code);
  async function login({ email, password, id }) {
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal((await read(response, 200)).user.id, id);
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
    assert(cookie);
    return cookie;
  }
  const [author, reviewer, observer] = await Promise.all(
    [identities.a, identities.b, identities.accessOnly].map(login),
  );
  const workshop = `/api/e2/projects/${project}/conversations`;
  const requests = `/api/e3/projects/${project}`;
  const stream = `/api/e6/projects/${project}/stream`;

  const sharedText = "Use the selected shared trial instructions";
  const { conversation } = await json(author, "POST", workshop, 201, {
    requestKey: randomUUID(),
    title: privateTitle,
  });
  const privatePath = `${workshop}/${conversation.id}`;
  const teammateWorkshop = await json(reviewer, "GET", workshop, 200);
  assert.deepEqual(teammateWorkshop.conversations, []);
  await json(reviewer, "GET", privatePath, 404, undefined, "NOT_FOUND");
  await json(author, "POST", `${privatePath}/messages`, 201, {
    requestKey: randomUUID(),
    expectedRevision: conversation.revision,
    text: privateText,
  });
  const updated = (await json(author, "GET", privatePath, 200)).conversation;
  const { message } = await json(author, "POST", `${privatePath}/messages`, 201, {
    requestKey: randomUUID(),
    expectedRevision: updated.revision,
    text: sharedText,
  });
  await json(author, "PUT", `${privatePath}/draft`, 200, {
    expectedRevision: 1,
    objective: "Retain proof of a local review after a handover",
    result: "A completed shared verification",
    criteria: ["Use the approved shared instructions"],
    impacts: "",
  });
  const ready = await json(author, "GET", privatePath, 200);
  const { preview: share } = await json(author, "POST", `${privatePath}/previews/share`, 201, {
    expectedRevision: ready.conversation.revision,
    draftRevision: ready.draft.revision,
    includeTitle: false,
    messageIds: [message.id],
    attachmentIds: [],
    excerpts: [],
  });
  await json(author, "POST", `${privatePath}/previews/${share.id}/confirm`, 200, {
    sha256: share.sha256,
  });
  const { preview: submission } = await json(
    author,
    "POST",
    `${requests}/submission-previews`,
    201,
    {
      requestKey: randomUUID(),
      source: {
        kind: "workshop",
        conversationId: conversation.id,
        previewId: share.id,
        sha256: share.sha256,
      },
    },
  );
  await json(author, "POST", `${requests}/submission-previews/${submission.id}/confirm`, 200, {
    sha256: submission.sha256,
  });
  let { request } = await json(author, "POST", `${requests}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: submission.id,
    sha256: submission.sha256,
  });
  const requestId = request.id;
  const path = `${requests}/requests/${requestId}`;
  const taskPath = (task) => `${path}/tasks/${task}/runs`;
  const handoverPath = `${path}/tasks/continue/handover`;
  const getRequest = async (cookie) => (await json(cookie, "GET", path, 200)).request;
  const command = (expectedVersion, fields) => ({
    requestKey: randomUUID(),
    expectedVersion,
    ...fields,
  });
  const planCommand = async (part, body, cookie = author) => {
    request = (await json(cookie, "PUT", `${path}/${part}`, 200, command(request.version, body)))
      .request;
  };
  await planCommand("triage", { channel: "application", risk: "low", priority: 4 });
  // D16: e, a manager who does not write the plan, sets its rule.
  const ruleManager = await login(identities.e);
  await asRuleManager(pool, projects.a, identities.e.id, () =>
    planCommand(
      "decision-rule",
      {
        rule: {
          mode: "named",
          reviewerIds: [identities.b.id],
          businessReviewerIds: [],
          technicalReviewerIds: [],
          independent: true,
        },
      },
      ruleManager,
    ),
  );
  await planCommand("plan", {
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "establish",
          title: "Establish baseline",
          deliverable: "A baseline receipt",
          criteria: ["Provide the baseline"],
          dependencies: [],
        },
        {
          key: "continue",
          title: "Continue the review",
          deliverable: "A fresh receipt",
          criteria: ["Keep the baseline history"],
          dependencies: [
            { requestId, planRevision: 1, taskKey: "establish", milestone: "simulation_completed" },
          ],
        },
      ],
    },
  });
  const approve = (cookie, view, status, code) =>
    json(
      cookie,
      "POST",
      `${path}/decisions`,
      status,
      command(view.version, {
        basisHash: view.approvalBasisHash,
        choice: "approve",
        comment: "Approve the exact current plan and authority basis",
      }),
      code,
    );
  const admission = (view) =>
    command(view.version, {
      basisHash: view.approvalBasisHash,
      planRevision: view.plan.revision,
    });
  request = (await approve(reviewer, request, 201)).request;
  const originalBasis = request.approvalBasisHash;
  const originalPlan = request.plan;
  const originalPacket = request.packet;
  assert.deepEqual(
    originalPacket.messages.map(({ text }) => text),
    [sharedText],
  );
  assert.equal(originalPacket.title, null);
  function assertShared(view) {
    const rendered = JSON.stringify(view);
    for (const text of [privateTitle, privateText, lateText])
      assert.equal(rendered.includes(text), false);
    assert.equal(view.id, requestId);
    assert.deepEqual(view.packet, originalPacket);
    assert.deepEqual(view.plan, originalPlan);
  }
  const run = async (cookie, id) => (await json(cookie, "GET", `${path}/runs/${id}`, 200)).run;
  async function waitForRun(cookie, id, state) {
    const deadline = performance.now() + 12000;
    do {
      const current = await run(cookie, id);
      if (current.state === state) return current;
      assert(
        ["queued", "running"].includes(current.state),
        `${state} was expected, received ${current.state}`,
      );
      await wait(30);
    } while (performance.now() < deadline);
    assert.fail(`The persisted run did not reach ${state}`);
  }
  const baseline = (await json(author, "POST", taskPath("establish"), 202, admission(request))).run;
  const completed = await waitForRun(reviewer, baseline.id, "simulated");
  assert.equal(completed.receipt.planHash, originalPlan.sha256);
  const first = (
    await json(author, "POST", taskPath("continue"), 202, admission(await getRequest(author)))
  ).run;
  assert.equal(await Promise.race([held.promise, wait(12000, null, { ref: false })]), first.id);
  assert.equal((await run(reviewer, first.id)).state, "running");

  const generation = async (id) =>
    BigInt(
      (
        await pool.query(
          "SELECT generation FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
          [project, id],
        )
      ).rows[0].generation,
    );
  const departingGeneration = await generation(identities.a.id);
  const nextFrame = streamFrames(await call(author, "GET", stream));
  const open = await nextFrame();
  const cursor = /^id: (\d+)$/m.exec(open)?.[1];
  assert(cursor);
  assert.match(await nextFrame(), /^event: presence$/m);
  assert.deepEqual(
    await json(observer, "DELETE", `/api/e1/projects/${project}/members/${identities.a.id}`, 200),
    { removed: true, cancelledInvitations: 0 },
  );
  assert((await generation(identities.a.id)) > departingGeneration);
  const removed = (
    await pool.query(
      `SELECT EXISTS (SELECT FROM project_memberships WHERE project_id=$1 AND user_id=$2) AS member,
            EXISTS (SELECT FROM project_capabilities WHERE project_id=$1 AND user_id=$2) AS grants,
            EXISTS (SELECT FROM workflow_role_assignments WHERE project_id=$1 AND user_id=$2) AS roles`,
      [project, identities.a.id],
    )
  ).rows[0];
  assert.deepEqual(removed, { member: false, grants: false, roles: false });
  assert.equal(await nextFrame(), "event: revoked\ndata: {}");
  assert.equal(await nextFrame(), null);
  await read(
    await call(author, "GET", stream, undefined, { "last-event-id": cursor }),
    404,
    "NOT_FOUND",
  );
  await json(author, "GET", path, 404, undefined, "NOT_FOUND");
  await json(author, "GET", "/api/e1/session", 200);
  const whileHeld = await getRequest(reviewer);
  assertShared(whileHeld);
  assert.notEqual(whileHeld.approvalBasisHash, originalBasis);
  assert.equal(whileHeld.decisions[0].invalidated, true);
  const task = whileHeld.taskEligibility.find(({ taskKey }) => taskKey === "continue");
  assert.equal(task.canAdmit, false);
  assert(task.blockedReasons.includes("DECISION_REQUIRED"));
  const fenced = await waitForRun(reviewer, first.id, "failed");
  assert.equal(fenced.reason, "AUTHORIZATION_CHANGED");
  assert.equal(fenced.receipt, null);
  const pending = await json(reviewer, "GET", handoverPath, 200);
  assert.equal(pending.status, "awaiting_stop");
  assert.equal(pending.predecessor.id, first.id);

  finish.resolve();
  const containmentDeadline = performance.now() + 12000;
  while (
    !(await pool.query("SELECT local_stopped_at FROM workflow_runs WHERE id=$1", [first.id]))
      .rows[0].local_stopped_at
  ) {
    assert(performance.now() < containmentDeadline, "The executor did not confirm containment");
    await wait(30);
  }
  assert.deepEqual(await run(observer, completed.id), completed);
  assertShared(await getRequest(observer));
  await json(reviewer, "GET", privatePath, 404, undefined, "NOT_FOUND");
  assert.equal((await json(author, "POST", "/api/e1/logout", 200, {})).signedOut, true);
  await json(author, "GET", "/api/e1/session", 401, undefined, "UNAUTHENTICATED");

  await stop();
  await start();
  await read(
    await call(author, "GET", stream, undefined, { "last-event-id": cursor }),
    401,
    "UNAUTHENTICATED",
  );
  const successor = await login(identities.b);
  const restored = await getRequest(successor);
  assertShared(restored);
  // The fenced run's stop witness may land after it was read as failed; nothing else changes.
  const { executorCalled: stoppedAfter, ...restoredFenced } = restored.runs[1];
  const { executorCalled: _beforeStop, ...fencedBefore } = fenced;
  assert.deepEqual([restored.runs[0], restoredFenced], [completed, fencedBefore]);
  assert.equal(typeof stoppedAfter, "boolean");
  await json(successor, "GET", privatePath, 404, undefined, "NOT_FOUND");
  const originalBasisCommand = { ...admission(restored), basisHash: originalBasis };
  await json(
    successor,
    "POST",
    taskPath("continue"),
    409,
    originalBasisCommand,
    "REVISION_CONFLICT",
  );
  assert.deepEqual(await getRequest(successor), restored);
  const reapproved = (await approve(successor, restored, 201)).request;
  assert.deepEqual(
    reapproved.decisions.map(({ invalidated }) => invalidated),
    [true, false],
  );
  assert.equal(reapproved.plan.revision, originalPlan.revision);
  assert.equal(reapproved.plan.sha256, originalPlan.sha256);
  await json(observer, "POST", taskPath("continue"), 403, admission(reapproved), "FORBIDDEN");
  await json(
    successor,
    "POST",
    taskPath("continue"),
    409,
    admission(reapproved),
    "REVISION_CONFLICT",
  );

  const mandate = await json(observer, "POST", handoverPath, 201, {
    ...admission(reapproved),
    predecessorRunId: fenced.id,
    successorId: identities.b.id,
  });
  assert.equal(mandate.status, "assigned");
  const acceptHandoverPath = `${handoverPath}/${mandate.grant.id}/accept`;
  const assigned = await getRequest(successor);
  assert.equal(assigned.version, mandate.requestVersion);
  const commands = [admission(assigned), admission(assigned)];
  const results = await Promise.all(
    commands.map((body) => call(successor, "POST", acceptHandoverPath, body)),
  );
  assert.deepEqual(results.map(({ status }) => status).sort(), [202, 409]);
  const accepted = results.findIndex(({ status }) => status === 202);
  const second = (await read(results[accepted], 202)).run;
  await read(results[1 - accepted], 409, "REVISION_CONFLICT");
  assert.notEqual(second.id, first.id);
  const confirmed = await waitForRun(successor, second.id, "simulated");
  assert.equal(confirmed.receipt.planHash, originalPlan.sha256);
  const replay = await json(successor, "POST", acceptHandoverPath, 200, commands[accepted]);
  assert.deepEqual(replay.run, confirmed);
  const final = await getRequest(observer);
  assertShared(final);
  assert.deepEqual(final.runs, [completed, { ...fenced, executorCalled: stoppedAfter }, confirmed]);
  assert.deepEqual(dispatched, [
    { id: completed.id, task: "establish" },
    { id: fenced.id, task: "continue" },
    { id: confirmed.id, task: "continue" },
  ]);

  const authority = (
    await pool.query(
      `SELECT x.actor_id,x.admitted_session_id,x.admitted_generation,x.basis_hash,
            EXISTS (SELECT FROM session s WHERE s.id=x.admitted_session_id AND s.user_id=x.actor_id) AS session_exists
       FROM workflow_runs x WHERE x.id=ANY($1::uuid[]) ORDER BY x.queued_at,x.id`,
      [[fenced.id, confirmed.id]],
    )
  ).rows;
  assert.equal(authority.length, 2);
  const [priorAttempt, successorAttempt] = authority;
  assert.equal(priorAttempt.actor_id, identities.a.id);
  assert.equal(BigInt(priorAttempt.admitted_generation), departingGeneration);
  assert.equal(priorAttempt.session_exists, false);
  assert.equal(priorAttempt.basis_hash, originalBasis);
  assert.equal(successorAttempt.actor_id, identities.b.id);
  assert.equal(BigInt(successorAttempt.admitted_generation), await generation(identities.b.id));
  assert.equal(successorAttempt.session_exists, true);
  assert.notEqual(successorAttempt.admitted_session_id, priorAttempt.admitted_session_id);
  assert.equal(successorAttempt.basis_hash, restored.approvalBasisHash);

  return {
    scope: "LOCAL",
    identities: 3,
    localProfile: "local-simulation",
    revokedStreamAndReads: true,
    sessionStillValidUntilExplicitLogout: true,
    authorityGenerationAdvanced: true,
    lateReceiptDenied: true,
    projectLineageSurvivedRestart: {
      planVersions: final.planHistory.length,
      votes: final.decisions.length,
      runs: final.runs.length,
    },
    privateWorkshopRemainedIsolated: true,
    successorUsedCurrentHumanDecision: true,
    namedHandoverConsumed: true,
    distinctSuccessorAttempt: true,
    duplicateClicks: { accepted: 1, conflict: 1, replayedSameRun: true },
  };
}

console.log(JSON.stringify(await runForgeLab("member-continuity", exercise), null, 2));
