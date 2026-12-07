import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { buildApp } from "../../apps/api/dist/app.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { deterministicExecutor } from "../../apps/api/dist/workflow/worker.js";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

async function exercise(config, pool, clean) {
  const { projects, identities } = await createFixtureE3(config);
  // e is a listed reviewer who never votes (CRV-03).
  await pool.query(
    `INSERT INTO project_capabilities (project_id,user_id,capability)
     VALUES ($1,$2,'project.review_plans'),($1,$3,'project.review_plans') ON CONFLICT DO NOTHING`,
    [projects.a, identities.c.id, identities.e.id],
  );
  const gitReader = createGitHubReader(undefined, async () => {
    assert.fail("The role and quorum fixture must remain local");
  });
  const execution = { started: Promise.withResolvers(), release: Promise.withResolvers() };
  const executor = {
    ...deterministicExecutor,
    async run(input, signal) {
      execution.started.resolve(input.runId);
      await execution.release.promise;
      return deterministicExecutor.run(input, signal);
    },
  };
  const app = buildApp(config, undefined, { ...config, gitReader, executor });
  clean.defer(() => app.close());
  clean.defer(() => execution.release.resolve());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const project = `/api/e3/projects/${projects.a}`;
  const another = `/api/e3/projects/${projects.b}`;

  function call(cookie, method, path, body) {
    return fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "3",
        ...(cookie ? { cookie } : {}),
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(10000),
    });
  }
  async function expectResponse(response, status, code) {
    const body = await response.json();
    assert.equal(response.status, status, body.error?.code);
    if (code) assert.equal(body.error?.code, code);
    return body;
  }
  async function expectCall(cookie, method, path, status, body, code) {
    return expectResponse(await call(cookie, method, path, body), status, code);
  }
  async function login(person) {
    const { email, password } = identities[person];
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal((await expectResponse(response, 200)).user.id, identities[person].id);
    const cookie = response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
    assert(cookie);
    return cookie;
  }
  const [author, initialReviewer, accessAdmin, otherProject] = await Promise.all(
    ["a", "b", "accessOnly", "d"].map(login),
  );
  // L4-RES-CAP-API: the access administrator changes one right through the capability command.
  async function capability(person, action, name) {
    const access = `/api/e1/projects/${projects.a}`;
    const userId = identities[person].id;
    const { members } = await expectCall(accessAdmin, "GET", `${access}/capability-grants`, 200);
    const expectedVersion = members.find((member) => member.userId === userId).version;
    await expectCall(accessAdmin, "POST", `${access}/members/${userId}/capabilities`, 200, {
      commandId: randomUUID(),
      action,
      capability: name,
      expectedVersion,
    });
  }
  assert.equal(
    new Set(["a", "b", "c", "accessOnly", "d"].map((key) => identities[key].id)).size,
    5,
  );

  const submitUrl = `${project}/requests`;
  const { preview } = await expectCall(author, "POST", `${project}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Keep the export usable from the keyboard",
      objective: "Confirm that the export keeps a predictable tab order",
      result: "A reviewed export",
      criteria: ["Reach the export action using the keyboard"],
      impacts: "",
    },
  });
  const submit = { requestKey: randomUUID(), previewId: preview.id, sha256: preview.sha256 };
  await expectCall(author, "POST", `${project}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  const submitted = await Promise.all([
    call(author, "POST", submitUrl, submit),
    call(author, "POST", submitUrl, submit),
  ]);
  assert.deepEqual(submitted.map(({ status }) => status).sort(), [200, 201]);
  const [first, replay] = await Promise.all(submitted.map((entry) => entry.json()));
  assert.equal(first.request.id, replay.request.id);
  assert.equal(first.request.revision, replay.request.revision);
  assert.equal(first.request.version, replay.request.version);
  const requestId = first.request.id;
  const detailUrl = `${submitUrl}/${requestId}`;
  const read = async (cookie) => (await expectCall(cookie, "GET", detailUrl, 200)).request;
  let detail = await read(author);
  const shared = await read(initialReviewer);
  assert.deepEqual(
    [shared.id, shared.revision, shared.version, shared.content],
    [detail.id, detail.revision, detail.version, detail.content],
  );
  const summary = (await expectCall(initialReviewer, "GET", submitUrl, 200)).requests;
  assert.deepEqual(
    summary.map(({ id }) => id),
    [requestId],
  );
  const {
    rows: [submission],
  } = await pool.query(
    `SELECT (SELECT count(*)::int FROM workflow_requests
                WHERE project_id=$1 AND request_key=$2) AS requests,
            (SELECT count(*)::int FROM outbox_events WHERE project_id=$1
                AND type='workflow.request_submitted' AND payload->>'id'=$3) AS events`,
    [projects.a, submit.requestKey, requestId],
  );
  assert.deepEqual(submission, { requests: 1, events: 1 });
  await expectCall(otherProject, "GET", detailUrl, 404, undefined, "NOT_FOUND");
  assert.deepEqual(
    (await expectCall(otherProject, "GET", `${another}/requests`, 200)).requests,
    [],
  );
  // SCOPE-01: a member of B cannot read A's request through B's own project path.
  const substituted = await call(otherProject, "GET", `${another}/requests/${requestId}`);
  assert.deepEqual(
    [substituted.status, (await substituted.json()).error?.code],
    [404, "NOT_FOUND"],
    "SCOPE-01 a request was read through another project",
  );

  const assignments = async () =>
    (await expectCall(author, "GET", `${project}/roles`, 200)).assignments;
  const assigned = (rows, actor) => {
    const found = rows.find(({ user }) => user.id === identities[actor].id);
    assert(found);
    return found;
  };
  const original = await assignments();
  const reviewerGrants = assigned(original, "b").capabilities;
  const adminGrants = assigned(original, "accessOnly").capabilities;
  const grantRecords = async () =>
    (
      await pool.query(
        `SELECT user_id,capability,grant_id FROM project_capabilities
         WHERE project_id=$1 AND user_id=ANY($2) ORDER BY user_id,capability`,
        [projects.a, [identities.b.id, identities.accessOnly.id]],
      )
    ).rows;
  const originalGrants = await grantRecords();
  assert.deepEqual(adminGrants, ["project.manage_access", "project.read"]);
  const reviewerRole = `${project}/roles/${identities.b.id}/business`;
  const adminRole = `${project}/roles/${identities.accessOnly.id}/engineering`;
  await expectCall(accessAdmin, "PUT", adminRole, 403, undefined, "FORBIDDEN");
  assert.deepEqual(await expectCall(author, "PUT", reviewerRole, 200), { changed: true });
  assert.deepEqual(await expectCall(author, "PUT", reviewerRole, 200), { changed: false });
  assert.deepEqual(await expectCall(author, "PUT", adminRole, 200), { changed: true });
  await expectCall(
    author,
    "PUT",
    `${project}/roles/${identities.d.id}/business`,
    404,
    undefined,
    "NOT_FOUND",
  );
  const overlapping = await assignments();
  assert.deepEqual(assigned(overlapping, "b").roles, ["business", "quality"]);
  assert.deepEqual(assigned(overlapping, "c").roles, ["business"]);
  assert.deepEqual(assigned(overlapping, "b").capabilities, reviewerGrants);
  assert.deepEqual(assigned(overlapping, "accessOnly").roles, ["engineering"]);
  assert.deepEqual(assigned(overlapping, "accessOnly").capabilities, adminGrants);
  assert.deepEqual(await grantRecords(), originalGrants);

  const command = (fields) => ({
    requestKey: randomUUID(),
    expectedVersion: detail.version,
    ...fields,
  });
  async function change(cookie, method, action, expectedStatus, fields) {
    const response = await expectCall(
      cookie,
      method,
      `${detailUrl}/${action}`,
      expectedStatus,
      command(fields),
    );
    detail = response.request;
  }
  const triage = { channel: "application", risk: "low", priority: 3 };
  await expectCall(accessAdmin, "PUT", `${detailUrl}/triage`, 403, command(triage), "FORBIDDEN");
  await change(author, "PUT", "triage", 200, triage);

  const otherAuthorSession = await login("a");
  assert.notEqual(otherAuthorSession, author);
  const expectedVersion = detail.version;
  const priorities = [1, 2];
  const competing = priorities.map((priority) => command({ ...triage, priority }));
  const [firstEdit, secondEdit, unrelatedRead] = await Promise.all([
    call(author, "PUT", `${detailUrl}/triage`, competing[0]),
    call(otherAuthorSession, "PUT", `${detailUrl}/triage`, competing[1]),
    call(otherProject, "GET", `${another}/requests`),
  ]);
  const edits = [firstEdit, secondEdit];
  const editStatuses = edits.map(({ status }) => status).sort();
  assert.deepEqual(editStatuses, [200, 409]);
  const winningEdit = edits.findIndex(({ status }) => status === 200);
  const winner = (await expectResponse(edits[winningEdit], 200)).request;
  assert.equal(winner.version, expectedVersion + 1);
  assert.equal(winner.priority, priorities[winningEdit]);
  await expectResponse(edits[1 - winningEdit], 409, "REVISION_CONFLICT");
  assert.deepEqual((await expectResponse(unrelatedRead, 200)).requests, []);
  detail = await read(author);
  assert.equal(detail.version, winner.version);
  assert.equal(detail.priority, winner.priority);
  const task = {
    key: "export",
    title: "Export keyboard flow",
    deliverable: "A keyboard-accessible export",
    criteria: ["Reach the export action using the keyboard"],
    dependencies: [],
  };
  // D16: e, a manager who does not write the plan, sets its rule.
  await asRuleManager(pool, projects.a, identities.e.id, async () =>
    change(await login("e"), "PUT", "decision-rule", 200, {
      rule: {
        mode: "two_distinct",
        reviewerIds: [identities.a.id, identities.b.id, identities.c.id, identities.e.id],
        businessReviewerIds: [],
        technicalReviewerIds: [],
        independent: true,
      },
    }),
  );
  await change(author, "PUT", "plan", 200, {
    plan: { format: "e3-plan-v1", tasks: [task] },
  });
  const questionFields = {
    text: "Which keyboard sequence is required?",
    recipientId: identities.b.id,
    blocking: true,
    taskKeys: [task.key],
  };
  await change(author, "POST", "questions", 201, questionFields);
  const [firstQuestion] = detail.questions;
  assert.equal(firstQuestion.recipient.id, identities.b.id);
  const question = `questions/${firstQuestion.id}`;
  const previousVersion = detail.version;
  await change(author, "PUT", question, 200, { ...questionFields, recipientId: identities.c.id });
  const [newQuestion] = detail.questions;
  assert.equal(newQuestion.id, firstQuestion.id);
  assert.equal(newQuestion.revision, firstQuestion.revision + 1);
  assert.equal(newQuestion.recipient.id, identities.c.id);
  assert.notEqual(newQuestion.contextHash, firstQuestion.contextHash);
  // COLLAB01 (CLR-B15): after the next responsible person changes, every session of every
  // participant reads the same request version and names the same accountable next actor, and
  // only that person may resolve the blocker.
  const otherReviewer = await login("c");
  async function accountable(sessions) {
    const seen = {};
    for (const [who, cookie] of Object.entries(sessions)) {
      const view = await read(cookie);
      assert.deepEqual(
        [view.id, view.revision, view.version],
        [requestId, detail.revision, detail.version],
        `ACCOUNTABLE-01 ${who} read another request version`,
      );
      const [blocker] = view.questions;
      assert.equal(
        blocker.recipient.id,
        identities.c.id,
        `ACCOUNTABLE-01 ${who} named another actor`,
      );
      assert(view.taskEligibility[0].blockedReasons.includes("QUESTION_BLOCKED"), who);
      seen[who] = blocker.answerEligibility;
    }
    const expected = Object.fromEntries(
      Object.keys(sessions).map((who) => [
        who,
        who === "c"
          ? { canAnswer: true, reason: null }
          : { canAnswer: false, reason: "NOT_ASSIGNED" },
      ]),
    );
    assert.deepEqual(seen, expected, "ACCOUNTABLE-02 someone other than c may answer");
  }
  await accountable({ a: author, b: initialReviewer, c: otherReviewer });
  await expectCall(
    author,
    "PUT",
    `${detailUrl}/${question}`,
    409,
    { ...command(questionFields), expectedVersion: previousVersion },
    "REVISION_CONFLICT",
  );
  await expectCall(
    initialReviewer,
    "POST",
    `${detailUrl}/${question}/answers`,
    403,
    command({ contextHash: firstQuestion.contextHash, text: "Use the Enter key." }),
    "NOT_ASSIGNED",
  );

  await expectCall(initialReviewer, "POST", "/api/e1/logout", 200, {});
  await expectCall(initialReviewer, "GET", detailUrl, 401, undefined, "UNAUTHENTICATED");
  const [reviewer, reviewerSecondTab] = await Promise.all([login("b"), login("b")]);
  assert.notEqual(reviewer, reviewerSecondTab);
  const currentReviewer = await read(reviewer);
  assert.equal(currentReviewer.id, requestId);
  assert.equal(currentReviewer.revision, detail.revision);
  assert.equal(currentReviewer.version, detail.version);
  assert.equal(currentReviewer.plan.revision, detail.plan.revision);
  assert.deepEqual(currentReviewer.plan.payload.tasks, [task]);
  assert.equal(currentReviewer.questions[0].recipient.id, identities.c.id);
  await accountable({ a: author, b: reviewer, b2: reviewerSecondTab, c: otherReviewer });

  const vote = { basisHash: detail.approvalBasisHash, choice: "approve", comment: "" };
  const voteUrl = `${detailUrl}/decisions`;
  assert.equal(detail.currentDecisionEligibility.reason, "OWN_PLAN");
  await expectCall(author, "POST", voteUrl, 403, command(vote), "SELF_REVIEW_FORBIDDEN");
  await expectCall(accessAdmin, "POST", voteUrl, 403, command(vote), "FORBIDDEN");
  await expectCall(undefined, "POST", voteUrl, 401, command(vote), "UNAUTHENTICATED");
  const reviewerVote = command(vote);
  const acceptedOnce = (await expectCall(reviewer, "POST", voteUrl, 201, reviewerVote)).request;
  const acceptedReplay = (await expectCall(reviewerSecondTab, "POST", voteUrl, 200, reviewerVote))
    .request;
  assert.deepEqual(acceptedReplay.decisions, acceptedOnce.decisions);
  detail = await read(author);
  const fromSecondTab = await read(reviewerSecondTab);
  assert.equal(
    fromSecondTab.currentDecisionEligibility.reason,
    "ALREADY_DECIDED",
    "MATERIAL-09 the vote just cast was not current",
  );
  await expectCall(reviewerSecondTab, "POST", voteUrl, 409, command(vote), "REVISION_CONFLICT");
  assert.deepEqual(
    detail.decisions.map(({ actor }) => actor.id),
    [identities.b.id],
  );
  assert(detail.taskEligibility[0].blockedReasons.includes("DECISION_REQUIRED"));
  assert(detail.taskEligibility[0].blockedReasons.includes("QUESTION_BLOCKED"));

  const cBefore = await read(otherReviewer);
  assert.equal(cBefore.id, requestId);
  assert.equal(cBefore.currentDecisionEligibility.canDecide, true);
  await change(otherReviewer, "POST", "decisions", 201, vote);
  detail = await read(author);
  assert.deepEqual(
    detail.decisions.map(({ actor }) => actor.id).sort(),
    [identities.b.id, identities.c.id].sort(),
  );
  assert(
    detail.decisions.every(
      ({ invalidated, basisHash }) => !invalidated && basisHash === vote.basisHash,
    ),
    "MATERIAL-09 a vote was not current when cast",
  );
  assert.deepEqual(detail.taskEligibility[0].blockedReasons, ["QUESTION_BLOCKED"]);
  const answer = { contextHash: newQuestion.contextHash, text: "Use the Enter key." };
  await expectCall(
    otherReviewer,
    "POST",
    `${detailUrl}/${question}/answers`,
    409,
    command({ ...answer, contextHash: firstQuestion.contextHash }),
    "REVISION_CONFLICT",
  );
  await change(otherReviewer, "POST", `${question}/answers`, 201, answer);
  detail = await read(author);
  assert.equal(detail.questions[0].answer.actor.id, identities.c.id);
  assert.equal(detail.taskEligibility[0].canAdmit, true);

  assert.deepEqual(await expectCall(author, "DELETE", reviewerRole, 200), { changed: true });
  assert.deepEqual(await expectCall(author, "DELETE", reviewerRole, 200), { changed: false });
  const remaining = assigned(await assignments(), "b");
  assert.deepEqual(remaining.roles, ["quality"]);
  assert.deepEqual(remaining.capabilities, reviewerGrants);
  assert.deepEqual(await grantRecords(), originalGrants);
  assert((await read(author)).decisions.every(({ invalidated }) => !invalidated));
  const {
    rows: [totals],
  } = await pool.query(
    `SELECT (SELECT count(*)::int FROM workflow_decisions WHERE request_id=$1) AS votes,
            (SELECT count(*)::int FROM workflow_runs WHERE request_id=$1) AS runs,
            (SELECT count(*)::int FROM workflow_role_history
                WHERE project_id=$2 AND target_id=$3 AND role='business') AS role_changes`,
    [requestId, projects.a, identities.b.id],
  );
  assert.deepEqual(totals, { votes: 2, runs: 0, role_changes: 2 });

  // CRV-03: a grant to a listed reviewer who has not voted keeps every vote and the live run.
  async function within(promise) {
    const timedOut = Symbol("timeout");
    const value = await Promise.race([promise, wait(10000, timedOut, { ref: false })]);
    assert.notEqual(value, timedOut, "The expected run observation did not arrive");
    return value;
  }
  const generationOf = async (person) =>
    (
      await pool.query(
        "SELECT generation::text FROM workflow_authority_versions WHERE project_id=$1 AND user_id=$2",
        [projects.a, identities[person].id],
      )
    ).rows[0].generation;
  const runState = async (id) => (await read(author)).runs.find((run) => run.id === id)?.state;
  detail = await read(author);
  const { run } = await expectCall(author, "POST", `${detailUrl}/tasks/${task.key}/runs`, 202, {
    requestKey: randomUUID(),
    expectedVersion: detail.version,
    basisHash: detail.approvalBasisHash,
    planRevision: detail.plan.revision,
  });
  assert.equal(await within(execution.started.promise), run.id);
  const nonVoterGeneration = await generationOf("e");
  await capability("e", "grant", "project.submit_requests");
  assert.notEqual(await generationOf("e"), nonVoterGeneration);
  const afterGrant = await read(author);
  assert.equal(afterGrant.approvalBasisHash, vote.basisHash);
  assert.deepEqual(
    afterGrant.decisions.map(({ invalidated }) => invalidated),
    [false, false],
  );
  assert.equal(await runState(run.id), "running");
  execution.release.resolve();
  const deadline = performance.now() + 10000;
  let finalState = await runState(run.id);
  while (finalState === "running" && performance.now() < deadline) {
    await wait(30);
    finalState = await runState(run.id);
  }
  assert.equal(finalState, "simulated");

  // CI-04: a right that neither the author's nor a voter's role in the decision depends on
  // leaves the approval intact, even though it moves the member's E3 authority generation.
  const approved = await read(author);
  const approvalOf = (view) => [
    view.approvalBasisHash,
    view.decisions.map(({ actor, invalidated }) => [actor.id, invalidated]),
    view.decision.status,
  ];
  const authorGeneration = await generationOf("a");
  await capability("a", "grant", "project.propose_pilot");
  assert.notEqual(await generationOf("a"), authorGeneration);
  assert.deepEqual(
    approvalOf(await read(author)),
    approvalOf(approved),
    "MATERIAL-01 an unrelated grant to the plan author voided the approval",
  );
  await capability("b", "grant", "project.propose_pilot");
  assert.deepEqual(
    approvalOf(await read(author)),
    approvalOf(approved),
    "MATERIAL-02 an unrelated grant to a voter voided their vote",
  );
  // The question's recipient binds the reviewer generation too: an unrelated grant keeps c's answer.
  await capability("c", "grant", "project.propose_pilot");
  assert.equal(
    (await read(author)).questions[0].answer.invalidated,
    false,
    "MATERIAL-10 an unrelated grant to the question's recipient voided the answer",
  );

  // A voter who loses project.review_plans still loses their own vote, and only theirs.
  await capability("b", "revoke", "project.review_plans");
  const afterLoss = await read(author);
  assert.deepEqual(
    Object.fromEntries(
      afterLoss.decisions.map(({ actor, invalidated }) => [actor.id, invalidated]),
    ),
    { [identities.b.id]: true, [identities.c.id]: false },
    "MATERIAL-03 a voter who lost project.review_plans kept their vote",
  );
  assert(afterLoss.taskEligibility[0].blockedReasons.includes("DECISION_REQUIRED"));
  // The author's project.manage_workflow is material: withdrawing it voids the whole basis.
  await capability("a", "revoke", "project.manage_workflow");
  const afterAuthorLoss = await read(author);
  assert.notEqual(
    afterAuthorLoss.approvalBasisHash,
    approved.approvalBasisHash,
    "MATERIAL-04 the plan author lost project.manage_workflow and the basis stayed",
  );
  assert(
    afterAuthorLoss.decisions.every(({ invalidated }) => invalidated),
    "MATERIAL-04 the plan author lost project.manage_workflow and a vote stayed current",
  );
  await capability("a", "grant", "project.manage_workflow");

  // CLR-B2: b writes the request, a the delegated plan; c rejects before b and e approve.
  await capability("b", "grant", "project.review_plans");
  const lateReviewer = await login("e");
  const { preview: rejectedPreview } = await expectCall(
    reviewer,
    "POST",
    `${project}/submission-previews`,
    201,
    {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        target: { kind: "unqualified" },
        title: "Keep the import usable from the keyboard",
        objective: "Confirm that the import keeps a predictable tab order",
        result: "A reviewed import",
        criteria: ["Reach the import action using the keyboard"],
        impacts: "",
      },
    },
  );
  await expectCall(
    reviewer,
    "POST",
    `${project}/submission-previews/${rejectedPreview.id}/confirm`,
    200,
    { sha256: rejectedPreview.sha256 },
  );
  let rejected = (
    await expectCall(reviewer, "POST", submitUrl, 201, {
      requestKey: randomUUID(),
      previewId: rejectedPreview.id,
      sha256: rejectedPreview.sha256,
    })
  ).request;
  const rejectedUrl = `${submitUrl}/${rejected.id}`;
  async function amend(cookie, method, action, expectedStatus, fields) {
    rejected = (
      await expectCall(cookie, method, `${rejectedUrl}/${action}`, expectedStatus, {
        requestKey: randomUUID(),
        expectedVersion: rejected.version,
        ...fields,
      })
    ).request;
  }
  await amend(author, "PUT", "triage", 200, triage);
  await amend(author, "PUT", "plan", 200, {
    plan: {
      format: "e3-plan-v1",
      budgetEur: 2,
      tasks: [{ ...task, key: "import", maxCostEur: 1 }],
    },
  });
  const pairRule = {
    mode: "two_distinct",
    reviewerIds: [identities.b.id, identities.c.id, identities.e.id],
    businessReviewerIds: [],
    technicalReviewerIds: [],
    independent: true,
  };
  // COLLAB04: the schema cannot store a non-independent rule (independent is literal true); no solo policy exists.
  const ruleRevision = rejected.decisionRule;
  await expectCall(
    author,
    "PUT",
    `${rejectedUrl}/decision-rule`,
    400,
    {
      requestKey: randomUUID(),
      expectedVersion: rejected.version,
      rule: { ...pairRule, independent: false },
    },
    "VALIDATION_ERROR",
  );
  assert.equal(
    (await expectCall(author, "GET", rejectedUrl, 200)).request.decisionRule,
    ruleRevision,
  );
  // D16: e, a manager who did not author the plan, sets its rule; the plan author may not.
  await capability("e", "grant", "project.manage_workflow");
  // NR-A4 (contract 2.5): a rule naming only the plan author waits on a named manager, and
  // under D16 that manager is not the plan author.
  await amend(lateReviewer, "PUT", "decision-rule", 200, {
    rule: { ...pairRule, mode: "named", reviewerIds: [identities.a.id] },
  });
  // Eligibility is the viewer's: read it as the plan author, who holds project.admit_recipe.
  rejected = (await expectCall(author, "GET", rejectedUrl, 200)).request;
  assert.deepEqual(
    rejected.decision,
    { status: "pending", waitingOn: "workflow_manager", resolutionOwnerId: identities.e.id },
    "NO-ELIGIBLE-01 a rule only the plan author could satisfy named no resolution owner",
  );
  assert.deepEqual(rejected.taskEligibility[0].blockedReasons, ["NO_ELIGIBLE_REVIEWER"]);
  await amend(lateReviewer, "PUT", "decision-rule", 200, { rule: pairRule });
  assert.equal(rejected.decision.waitingOn, "reviewers");
  const ballot = (choice) => ({ basisHash: rejected.approvalBasisHash, choice, comment: "" });
  const rejectedVotes = `${rejectedUrl}/decisions`;
  // COLLAB04: an agent has no session of its own and cannot name another principal.
  await expectCall(undefined, "POST", rejectedVotes, 401, {}, "UNAUTHENTICATED");
  await expectCall(
    reviewer,
    "POST",
    rejectedVotes,
    400,
    {
      requestKey: randomUUID(),
      expectedVersion: rejected.version,
      ...ballot("approve"),
      actorId: identities.e.id,
    },
    "VALIDATION_ERROR",
  );
  await amend(otherReviewer, "POST", "decisions", 201, ballot("reject"));
  await amend(lateReviewer, "POST", "decisions", 201, ballot("approve"));
  // The request author is not the plan author, so b counts as an independent human.
  await amend(reviewer, "POST", "decisions", 201, ballot("approve"));
  const runsOf = async () =>
    (
      await pool.query("SELECT count(*)::int AS n FROM workflow_runs WHERE request_id=$1", [
        rejected.id,
      ])
    ).rows[0].n;
  rejected = (await expectCall(author, "GET", rejectedUrl, 200)).request;
  assert.deepEqual(
    rejected.decisions.map(({ actor, choice, invalidated }) => [actor.id, choice, invalidated]),
    [
      [identities.c.id, "reject", false],
      [identities.e.id, "approve", false],
      [identities.b.id, "approve", false],
    ],
    // e's E3 generation moved with project.manage_workflow before it voted; its vote records
    // the reviewer generation, which did not.
    "MATERIAL-09 a vote cast after an unrelated grant was not current",
  );
  // DECISION-STATUS (CI-11): a current reject is shown as such, not as a pending decision.
  assert.deepEqual(
    [rejected.taskEligibility[0].blockedReasons, rejected.decision.status],
    [["DECISION_REJECTED"], "rejected"],
    "DECISION-STATUS-01 a rejected plan showed the pending reason",
  );
  // N/N-1 (contract 2.11): an older client keeps its own vocabulary and never sees new fields.
  const legacyView = await fetch(origin + rejectedUrl, {
    headers: { cookie: author, "x-crewmunk-project-representation": "2" },
    signal: AbortSignal.timeout(10000),
  });
  const { request: legacy } = await expectResponse(legacyView, 200);
  assert.deepEqual(
    [Object.hasOwn(legacy, "decision"), legacy.taskEligibility[0].blockedReasons],
    [false, ["DECISION_REQUIRED"]],
    "LEGACY-01 a representation 2 client received the new decision state",
  );
  // CI-04: an unrelated grant moves the rejecting voter's generation but keeps the reject.
  const rejecterGeneration = await generationOf("c");
  await capability("c", "grant", "project.manage_roles");
  assert.notEqual(await generationOf("c"), rejecterGeneration);
  rejected = (await expectCall(author, "GET", rejectedUrl, 200)).request;
  assert.deepEqual(
    [rejected.decisions.map(({ invalidated }) => invalidated), rejected.decision.status],
    [[false, false, false], "rejected"],
    "MATERIAL-05 an unrelated grant to the rejecting voter voided the reject",
  );
  // Withdrawing and restoring the right the reject rests on lapses it: a re-grant revives nothing.
  await capability("c", "revoke", "project.review_plans");
  await capability("c", "grant", "project.review_plans");
  rejected = (await expectCall(author, "GET", rejectedUrl, 200)).request;
  assert.deepEqual(
    rejected.decisions.map(({ invalidated }) => invalidated),
    [true, false, false],
    "MATERIAL-06 a reject survived its voter's withdrawn and restored review right",
  );
  assert(rejected.taskEligibility[0].blockedReasons.includes("DECISION_REQUIRED"));
  assert.equal(rejected.state, "awaiting_decision");
  assert.deepEqual(rejected.decision, {
    status: "pending",
    waitingOn: "reviewers",
    resolutionOwnerId: null,
  });
  // CLR-B2 residual: the lapsed rejecter leaves the reviewers; only a rule revision can resolve it.
  await capability("c", "revoke", "project.review_plans");
  rejected = (await expectCall(author, "GET", rejectedUrl, 200)).request;
  assert.deepEqual(
    [rejected.decision, rejected.taskEligibility[0].blockedReasons],
    [
      { status: "pending", waitingOn: "workflow_manager", resolutionOwnerId: identities.e.id },
      ["NO_ELIGIBLE_REVIEWER"],
    ],
    "STUCK-REJECT-01 a lapsed reject whose voter left named no resolution owner",
  );
  await capability("c", "grant", "project.review_plans");
  // Two scheduler sweeps run every 2 s; none may admit the plan without c's consent.
  await wait(5000);
  assert.equal(await runsOf(), 0);
  // Positive control: c decides again under current authority and the scheduler admits.
  await amend(otherReviewer, "POST", "decisions", 201, ballot("approve"));
  const admitDeadline = performance.now() + 10000;
  while ((await runsOf()) === 0 && performance.now() < admitDeadline) await wait(100);
  assert.equal(await runsOf(), 1);

  // COLLAB06 (CLR-B4): two eligible humans start from the same version of one request. Each
  // replan, question reassignment and revision commits once and the other meets
  // REVISION_CONFLICT, while an unrelated request of the same project progresses concurrently.
  // c holds project.review_plans again since the STUCK-REJECT-01 positive control.
  await capability("c", "grant", "project.manage_workflow");
  const rival = await login("c");
  async function submitRequest(title) {
    const { preview: draft } = await expectCall(
      author,
      "POST",
      `${project}/submission-previews`,
      201,
      {
        requestKey: randomUUID(),
        source: {
          kind: "direct",
          target: { kind: "unqualified" },
          title,
          objective: "Keep competing edits explicit",
          result: "One committed edit per version",
          criteria: ["Refuse the stale edit"],
          impacts: "",
        },
      },
    );
    await expectCall(author, "POST", `${project}/submission-previews/${draft.id}/confirm`, 200, {
      sha256: draft.sha256,
    });
    return (
      await expectCall(author, "POST", submitUrl, 201, {
        requestKey: randomUUID(),
        previewId: draft.id,
        sha256: draft.sha256,
      })
    ).request;
  }
  const contested = await submitRequest("Contested edits");
  const unrelated = await submitRequest("Unrelated edits");
  const urlOf = (r) => `${submitUrl}/${r.id}`;
  const current = async (r) => (await expectCall(author, "GET", urlOf(r), 200)).request;
  const races = [];
  async function race(name, method, route, fieldsA, fieldsC) {
    const [base, side] = await Promise.all([current(contested), current(unrelated)]);
    const send = (cookie, r, verb, path, version, fields) =>
      call(cookie, verb, `${urlOf(r)}/${path}`, {
        requestKey: randomUUID(),
        expectedVersion: version,
        ...fields,
      });
    const [fromA, fromC, other] = await Promise.all([
      send(author, contested, method, route, base.version, fieldsA),
      send(rival, contested, method, route, base.version, fieldsC),
      send(author, unrelated, "PUT", "triage", side.version, {
        channel: "application",
        risk: "low",
        priority: races.length + 1,
      }),
    ]);
    const statuses = [fromA.status, fromC.status];
    assert.deepEqual([...statuses].sort(), [200, 409], name);
    const won = statuses.indexOf(200);
    const winner = (await expectResponse([fromA, fromC][won], 200)).request;
    await expectResponse([fromA, fromC][1 - won], 409, "REVISION_CONFLICT");
    assert.equal(winner.version, base.version + 1, name);
    assert.equal((await expectResponse(other, 200)).request.version, side.version + 1, name);
    assert.equal((await current(contested)).version, winner.version, name);
    races.push({ name, winner: won === 0 ? "a" : "c", unrelatedProgressed: true });
    return { winner, fields: [fieldsA, fieldsC][won] };
  }
  const contestedTriage = await current(contested);
  await expectCall(author, "PUT", `${urlOf(contested)}/triage`, 200, {
    requestKey: randomUUID(),
    expectedVersion: contestedTriage.version,
    channel: "application",
    risk: "low",
    priority: 2,
  });
  const contestedTask = (title) => ({
    format: "e3-plan-v1",
    tasks: [{ ...task, key: "contested", title }],
  });
  const replan = await race(
    "replan",
    "PUT",
    "plan",
    { plan: contestedTask("Plan from A") },
    { plan: contestedTask("Plan from C") },
  );
  assert.equal(replan.winner.plan.payload.tasks[0].title, replan.fields.plan.tasks[0].title);
  const beforeQuestion = await current(contested);
  const asked = await expectCall(author, "POST", `${urlOf(contested)}/questions`, 201, {
    requestKey: randomUUID(),
    expectedVersion: beforeQuestion.version,
    text: "Who checks the keyboard order?",
    recipientId: identities.b.id,
    blocking: false,
    taskKeys: ["contested"],
  });
  const [contestedQuestion] = asked.request.questions;
  const reassigned = await race(
    "question reassignment",
    "PUT",
    `questions/${contestedQuestion.id}`,
    {
      text: contestedQuestion.text,
      recipientId: identities.a.id,
      blocking: false,
      taskKeys: ["contested"],
    },
    {
      text: contestedQuestion.text,
      recipientId: identities.c.id,
      blocking: false,
      taskKeys: ["contested"],
    },
  );
  const [latestQuestion] = reassigned.winner.questions;
  assert.equal(latestQuestion.revision, contestedQuestion.revision + 1);
  assert.equal(latestQuestion.recipient.id, reassigned.fields.recipientId);
  const revision = (title) => ({
    title,
    objective: "Keep competing edits explicit",
    result: "One committed edit per version",
    criteria: ["Refuse the stale edit"],
    impacts: "",
  });
  const revised = await race(
    "revision",
    "PUT",
    "revision",
    revision("Revised by A"),
    revision("Revised by C"),
  );
  assert.equal(revised.winner.revision, 2);
  assert.equal(revised.winner.title, revised.fields.title);

  // D16 (owner: "Refuser à l'auteur"): the plan author cannot set or change the rule of their
  // own plan. Another manager may; the votes recorded on that plan revision are then reset and
  // stay in history, refusals included, with the rule change that superseded them.
  let ruled = await submitRequest("Rule of an authored plan");
  const ruledUrl = urlOf(ruled);
  async function onRuled(cookie, method, action, expectedStatus, fields, code) {
    const body = await expectCall(
      cookie,
      method,
      `${ruledUrl}/${action}`,
      expectedStatus,
      command({ ...fields, expectedVersion: ruled.version }),
      code,
    );
    if (body.request) ruled = body.request;
    return body;
  }
  await onRuled(author, "PUT", "triage", 200, triage);
  await onRuled(author, "PUT", "plan", 200, { plan: contestedTask("Plan from A") });
  const ruleOf = (mode, ids) => ({
    rule: {
      mode,
      reviewerIds: ids,
      businessReviewerIds: [],
      technicalReviewerIds: [],
      independent: true,
    },
  });
  const pair = ruleOf("two_distinct", [identities.b.id, identities.e.id]);
  const ownRule = await call(
    author,
    "PUT",
    `${ruledUrl}/decision-rule`,
    command({ ...pair, expectedVersion: ruled.version }),
  );
  assert.equal(ownRule.status, 403, "OWN-PLAN-RULE-01 the plan author set its rule");
  assert.equal((await ownRule.json()).error.code, "OWN_PLAN_RULE");
  await onRuled(rival, "PUT", "decision-rule", 200, pair);
  const pairBasis = ruled.approvalBasisHash;
  await onRuled(reviewer, "POST", "decisions", 201, {
    basisHash: pairBasis,
    choice: "reject",
    comment: "Not this plan",
  });
  assert.equal(ruled.decision.status, "rejected");
  // The reviewer's scenario: after b's refusal the author narrows the rule to e alone.
  const narrowed = ruleOf("named", [identities.e.id]);
  const refusal = await onRuled(author, "PUT", "decision-rule", 403, narrowed, "OWN_PLAN_RULE");
  assert.match(refusal.error.message, /auteur/);
  const afterRefusal = await current(ruled);
  assert.deepEqual(
    [afterRefusal.decisionRule, afterRefusal.decision.status],
    [ruled.decisionRule, "rejected"],
    "OWN-PLAN-RULE-02 the plan author changed the rule after a refusal",
  );
  // A manager who did not author the plan changes it; the refusal is kept and superseded.
  const replacement = command({ ...narrowed, expectedVersion: ruled.version });
  ruled = (await expectCall(rival, "PUT", `${ruledUrl}/decision-rule`, 200, replacement)).request;
  const superseded = ruled.decisions.map(({ actor, choice, invalidated, supersededByRule }) => [
    actor.id,
    choice,
    invalidated,
    supersededByRule && [supersededByRule.revision, supersededByRule.actor.id],
  ]);
  assert.deepEqual(
    superseded,
    [[identities.b.id, "reject", true, [ruled.decisionRule.revision, identities.c.id]]],
    "OWN-PLAN-RULE-03 the replaced rule's refusal was lost or not marked superseded",
  );
  assert.equal(ruled.decision.status, "pending");
  const replayed = (await expectCall(rival, "PUT", `${ruledUrl}/decision-rule`, 200, replacement))
    .request;
  assert.deepEqual(
    [replayed.version, replayed.decisionRule.revision, replayed.decisions.length],
    [ruled.version, ruled.decisionRule.revision, 1],
    "OWN-PLAN-RULE-04 a replayed rule change applied twice",
  );
  await onRuled(lateReviewer, "POST", "decisions", 201, {
    basisHash: ruled.approvalBasisHash,
    choice: "approve",
    comment: "",
  });
  assert.equal(ruled.decision.status, "approved");

  // D16 at evaluation: a rule its plan's author set never governs that plan, whenever it was set.
  async function bypass(title) {
    let view = await submitRequest(title);
    const url = urlOf(view);
    const step = async (cookie, method, action, expectedStatus, fields, code) => {
      const body = await expectCall(
        cookie,
        method,
        `${url}/${action}`,
        expectedStatus,
        command({ ...fields, expectedVersion: view.version }),
        code,
      );
      if (body.request) view = body.request;
      return body;
    };
    await step(author, "PUT", "triage", 200, triage);
    return { step, read: () => expectCall(author, "GET", url, 200).then((x) => x.request) };
  }
  const vetoed = async (request, label) => {
    const view = await request.read();
    const vote = await call(
      lateReviewer,
      "POST",
      `${urlOf(view)}/decisions`,
      command({
        // The governed plan has no basis; a well-formed one must still meet the refusal.
        basisHash: view.approvalBasisHash ?? "0".repeat(64),
        choice: "approve",
        comment: "",
        expectedVersion: view.version,
      }),
    );
    assert.deepEqual(
      [vote.status, (await vote.json()).error?.code],
      [403, "RULE_SET_BY_AUTHOR"],
      `${label} e approved a plan governed by its author's rule`,
    );
    const after = await request.read();
    assert.deepEqual(
      [after.decisionRule, after.approvalBasisHash, after.decision.status, after.decisions],
      [null, null, "none", []],
      `${label} the author's rule governed the plan`,
    );
    assert.equal(after.decision.waitingOn, "workflow_manager", label);
    assert.notEqual(after.decision.resolutionOwnerId, identities.a.id, label);
    // The voter and every reader are told why: the author's rule cannot decide the author's plan.
    const asVoter = (await expectCall(lateReviewer, "GET", urlOf(view), 200)).request;
    assert.deepEqual(
      [asVoter.currentDecisionEligibility.reason, after.decision.ruleSetByAuthor],
      ["RULE_SET_BY_AUTHOR", true],
      `${label} the set-aside rule was not named as the reason`,
    );
    // The way out: c, a manager who did not write the plan, sets the rule and e approves.
    await request.step(rival, "PUT", "decision-rule", 200, ruleOf("named", [identities.e.id]));
    const governed = await request.read();
    await expectCall(
      lateReviewer,
      "POST",
      `${urlOf(view)}/decisions`,
      201,
      command({
        basisHash: governed.approvalBasisHash,
        choice: "approve",
        comment: "",
        expectedVersion: governed.version,
      }),
    );
    const decided = (await request.read()).decision;
    assert.deepEqual(
      [decided.status, decided.ruleSetByAuthor],
      ["approved", undefined],
      `${label} another manager's rule did not let e approve`,
    );
  };
  // Scenario A: the manager sets the rule before any plan exists, then writes the plan.
  const early = await bypass("Rule before the author's plan");
  await early.step(author, "PUT", "decision-rule", 200, ruleOf("named", [identities.e.id]));
  await early.step(author, "PUT", "plan", 200, { plan: contestedTask("Plan from A") });
  await vetoed(early, "OWN-PLAN-RULE-06");
  // Scenario B: c writes revision 1, a sets the rule (c is the author), then a writes revision 2.
  const handed = await bypass("Rule before the author's replan");
  await handed.step(rival, "PUT", "plan", 200, { plan: contestedTask("Plan from C") });
  await handed.step(author, "PUT", "decision-rule", 200, ruleOf("named", [identities.e.id]));
  await handed.step(author, "PUT", "plan", 200, { plan: contestedTask("Plan from A") });
  await vetoed(handed, "OWN-PLAN-RULE-07");

  // CI-04 (0046): a membership or project.read change, even undone, voids the vote it reaches.
  const eVote = async () =>
    (await current(ruled)).decisions.findLast(({ actor }) => actor.id === identities.e.id);
  async function revote(label) {
    const view = await current(ruled);
    await expectCall(await login("e"), "POST", `${ruledUrl}/decisions`, 201, {
      ...command({ basisHash: view.approvalBasisHash, choice: "approve", comment: "" }),
      expectedVersion: view.version,
    });
    assert.equal((await eVote()).invalidated, false, label);
  }
  assert.equal((await eVote()).invalidated, false);
  const {
    rows: [orgMembership],
  } = await pool.query(
    `DELETE FROM organization_memberships om USING projects p
     WHERE p.id=$1 AND om.organization_id=p.organization_id AND om.user_id=$2
     RETURNING row_to_json(om.*) AS row`,
    [projects.a, identities.e.id],
  );
  await pool.query(
    "INSERT INTO organization_memberships SELECT * FROM json_populate_record(null::organization_memberships,$1)",
    [orgMembership.row],
  );
  assert.equal(
    (await eVote()).invalidated,
    true,
    "MATERIAL-11 a vote survived its voter leaving and rejoining the organization",
  );
  await revote("MATERIAL-11 control");
  const readRight = [projects.a, identities.e.id];
  await pool.query(
    "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
    readRight,
  );
  await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", readRight);
  assert.equal(
    (await eVote()).invalidated,
    true,
    "MATERIAL-12 a vote survived its voter's project.read withdrawn and restored",
  );
  await revote("MATERIAL-12 control");
  const {
    rows: [eRights],
  } = await pool.query(
    "SELECT array_agg(capability) AS rights FROM project_capabilities WHERE project_id=$1 AND user_id=$2",
    readRight,
  );
  await expectCall(
    accessAdmin,
    "DELETE",
    `/api/e1/projects/${projects.a}/members/${identities.e.id}`,
    200,
  );
  await pool.query("INSERT INTO project_memberships(project_id,user_id) VALUES($1,$2)", readRight);
  for (const right of eRights.rights)
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,$3)", [...readRight, right]);
  assert.equal(
    (await eVote()).invalidated,
    true,
    "MATERIAL-13 a vote survived its voter leaving and rejoining the project",
  );
  // A vote a newer plan revision replaced is not shown as superseded by a later rule change.
  ruled = await current(ruled);
  await onRuled(author, "PUT", "plan", 200, { plan: contestedTask("Plan from A, revised") });
  await onRuled(rival, "PUT", "decision-rule", 200, pair);
  const replanned = ruled.decisions.findLast(({ actor }) => actor.id === identities.e.id);
  assert.deepEqual(
    [replanned.invalidated, replanned.supersededByRule],
    [true, null],
    "SUPERSEDED-CAUSE-01 a vote replaced by a replan was shown as superseded by a rule",
  );

  return {
    level: "LOCAL",
    cases: ["COLLAB01", "COLLAB03", "COLLAB04", "COLLAB06"],
    scope: "PostgreSQL and loopback HTTP with distinct synthetic accounts",
    observed: {
      submissionStatuses: [200, 201],
      concurrentEditStatuses: editStatuses,
      concurrentEditVersionAdvance: winner.version - expectedVersion,
      durableRequests: submission.requests,
      submissionEvents: submission.events,
      reviewerReauthenticated: true,
      accountableNextActor: "c in all sessions of a, b and c; only c may answer",
      questionRevisions: [firstQuestion.revision, newQuestion.revision],
      staleQuestionDenied: true,
      grantsUnchangedAfterRoleChanges: true,
      accessAdministratorSelfGrant: "403",
      oneReviewerWithTwoRolesAndSessions: "one vote, quorum pending",
      authorSelfReview: "403",
      unauthenticatedVote: "401",
      eligibleVotes: totals.votes,
      runs: totals.runs,
      unrelatedGrantToNonVotingReviewer: "basis, both votes and the live run kept",
      unrelatedGrantToPlanAuthor: "basis, votes and approval kept",
      unrelatedGrantToVoter: "vote kept; a reject stays a reject",
      voterLostReviewRights: "own vote ineligible, other vote kept, quorum pending",
      planAuthorLostManageWorkflow: "basis moved, every vote ineligible",
      nonIndependentRuleUnstorable: "400 schema refusal; no solo policy exists",
      agentWithoutSession: "401",
      voteNamingAnotherPrincipal: "400",
      requestAuthorNotPlanAuthor: "counted once",
      rejectBeforeQuorum:
        "admission blocked (DECISION_REQUIRED); rejected status proven by domain tests",
      rejectLostEligibility: "pending, no autonomous admission after two sweeps",
      rejecterDecidedAgain: "approved and admitted autonomously",
      separateHumanRaces: races,
      planAuthorRuleChange: "403 OWN_PLAN_RULE, before and after a refusal",
      authorRuleNeverGoverns: "rule set before the plan or before a replan: no rule, vote 403",
      membershipAndReadChanges:
        "organization, project.read and project membership round trips void",
      otherManagerRuleChange: "votes reset; the refusal kept, superseded by the new rule",
    },
  };
}

const receipt = await runForgeLab("role-quorum", exercise);
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
