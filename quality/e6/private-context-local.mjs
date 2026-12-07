import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { buildApp } from "../../apps/api/dist/app.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { createGitHubReader } from "../../apps/api/dist/workflow/git-reader.js";
import { ROOT, availablePort } from "../e2/run.mjs";
import { runForgeLab } from "../e5/forge-lab.mjs";
import { asRuleManager } from "./rule-manager.mjs";

const hash = (text) => createHash("sha256").update(text).digest("hex");

async function exercise(config, pool, clean) {
  const { projects, identities } = await createFixtureE3(config);
  // Give both actors a working private workshop of their own in the isolated fixture.
  // This exercises ownership checks independently of their general workshop eligibility.
  await pool.query(
    `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES ($1,$2,'project.use_workshop'),($3,$4,'project.use_workshop')
       ON CONFLICT DO NOTHING`,
    [projects.a, identities.accessOnly.id, projects.b, identities.d.id],
  );
  const privateTitle = "Owner-only draft title";
  const privateTranscript = "Owner-only transcript with private context";
  const privateAttachment = {
    name: "owner-only-evidence.txt",
    text: "Owner-only attachment bytes",
  };
  const sharedTranscript = "Use the keyboard to confirm. É\n";
  const sharedAttachment = { name: "chosen-instructions.txt", text: "Press Enter. É\r\n" };
  const draft = {
    objective: "Make confirmation predictable",
    result: "Document the keyboard shortcut",
    criteria: ["Confirm with Enter"],
    impacts: "",
  };
  const derived = `Private simulated summary: ${privateTranscript}`;
  let simulatorCalls = 0;
  const simulator = {
    async run(input, signal) {
      signal.throwIfAborted();
      simulatorCalls += 1;
      assert.deepEqual(
        input.messages.map(({ text }) => text),
        [privateTranscript],
      );
      assert.deepEqual(
        input.attachments.map(({ text }) => text),
        [privateAttachment.text],
      );
      return { text: derived, citations: [] };
    },
  };
  const gitReader = createGitHubReader(undefined, async () => {
    assert.fail("The private context fixture must remain local");
  });
  const gallery = await prepareLocalGallery({
    directory: join(ROOT, "quality/e5/gallery"),
    correctedDirectory: join(ROOT, "quality/e6/gallery"),
    fixturePath: config.fixturePath,
    port: await availablePort(),
  });
  const app = buildApp(
    config,
    { artifactRoot: join(config.artifactRoot, "e2"), simulationOnly: true, simulator },
    { ...config, gitReader },
    gallery,
  );
  clean.defer(() => app.close());
  const origin = await app.listen({ host: "127.0.0.1", port: 0 });
  const workshop = `/api/e2/projects/${projects.a}/conversations`;
  const otherWorkshop = `/api/e2/projects/${projects.b}/conversations`;
  const shared = `/api/e3/projects/${projects.a}`;
  const otherShared = `/api/e3/projects/${projects.b}`;

  function call(cookie, method, path, data) {
    return fetch(origin + path, {
      method,
      headers: {
        origin: config.webOrigin,
        "x-crewmunk-csrf": "1",
        ...(cookie ? { cookie } : {}),
        ...(data === undefined ? {} : { "content-type": "application/json" }),
      },
      body: data === undefined ? undefined : JSON.stringify(data),
      signal: AbortSignal.timeout(10000),
    });
  }
  async function decode(response, expected) {
    assert.equal(response.status, expected);
    return response.json();
  }
  const json = async (cookie, method, path, status, data) =>
    decode(await call(cookie, method, path, data), status);
  async function login({ email, password, id }) {
    const response = await call(undefined, "POST", "/api/e1/login", { email, password });
    assert.equal((await decode(response, 200)).user.id, id);
    return response.headers
      .getSetCookie()
      .map((item) => item.split(";", 1)[0])
      .join("; ");
  }
  let denials = 0;
  async function denied(cookie, method, path, status, code, data) {
    const response = await call(cookie, method, path, data);
    assert.equal(response.headers.get("content-disposition"), null);
    const value = await decode(response, status);
    assert.deepEqual(Object.keys(value), ["error"]);
    assert.equal(value.error.code, code);
    denials += 1;
  }
  const hidden = (cookie, path) => denied(cookie, "GET", path, 404, "NOT_FOUND");
  const [owner, teammate, administrator, outsider] = await Promise.all(
    ["a", "b", "accessOnly", "d"].map((key) => login(identities[key])),
  );
  const create = async (cookie, list, title) =>
    (await json(cookie, "POST", list, 201, { requestKey: randomUUID(), title })).conversation;
  const ownerConversation = await create(owner, workshop, privateTitle);
  const teammateConversation = await create(teammate, workshop, "Colleague's separate draft");
  const adminConversation = await create(administrator, workshop, "Administrator's separate draft");
  const outsiderConversation = await create(outsider, otherWorkshop, "Other project draft");
  const own = `${workshop}/${ownerConversation.id}`;
  const teammateOwn = `${workshop}/${teammateConversation.id}`;

  async function listOnly(cookie, list, ownId) {
    const { conversations } = await json(cookie, "GET", list, 200);
    assert.deepEqual(
      conversations.map(({ id }) => id),
      [ownId],
    );
  }
  await listOnly(owner, workshop, ownerConversation.id);
  await listOnly(teammate, workshop, teammateConversation.id);
  await listOnly(administrator, workshop, adminConversation.id);
  await listOnly(outsider, otherWorkshop, outsiderConversation.id);
  await hidden(outsider, workshop);

  const add = async (text, expectedRevision) =>
    (
      await json(owner, "POST", `${own}/messages`, 201, {
        text,
        expectedRevision,
        requestKey: randomUUID(),
      })
    ).message;
  const hiddenMessage = await add(privateTranscript, ownerConversation.revision);
  const next = await json(owner, "GET", own, 200);
  const chosenMessage = await add(sharedTranscript, next.conversation.revision);
  const attach = async ({ name, text }) =>
    (
      await json(owner, "POST", `${own}/attachments`, 201, {
        name,
        mediaType: "text/plain",
        base64: Buffer.from(text).toString("base64"),
      })
    ).attachment;
  const hiddenFile = await attach(privateAttachment);
  const chosenFile = await attach(sharedAttachment);
  await json(owner, "PUT", `${own}/draft`, 200, { ...draft, expectedRevision: 1 });
  const beforeInference = await json(owner, "GET", own, 200);
  assert.deepEqual(
    beforeInference.messages.map(({ text }) => text),
    [privateTranscript, sharedTranscript],
  );
  const hiddenFilePath = `${own}/attachments/${hiddenFile.id}`;
  const ownerFile = await call(owner, "GET", hiddenFilePath);
  assert.equal(ownerFile.status, 200);
  assert.deepEqual(Buffer.from(await ownerFile.arrayBuffer()), Buffer.from(privateAttachment.text));

  const { preview: inference } = await json(owner, "POST", `${own}/previews/inference`, 201, {
    profileId: "local-deterministic",
    expectedRevision: beforeInference.conversation.revision,
    messageIds: [hiddenMessage.id],
    attachmentIds: [hiddenFile.id],
    excerpts: [],
  });
  const inferencePath = `${own}/previews/${inference.id}`;
  const savedInference = (await json(owner, "GET", inferencePath, 200)).preview;
  assert(savedInference.canonicalJson.includes(privateTranscript));
  assert(savedInference.canonicalJson.includes(privateAttachment.text));
  await json(owner, "POST", `${inferencePath}/confirm`, 200, { sha256: inference.sha256 });
  const { attempt } = await json(owner, "POST", `${own}/attempts`, 202, {
    requestKey: randomUUID(),
    previewId: inference.id,
    sha256: inference.sha256,
  });
  const tracePath = `${own}/attempts/${attempt.id}`;
  const finished = (await json(owner, "GET", `${tracePath}/wait`, 200)).attempt;
  assert.equal(finished.state, "completed");
  assert.equal(finished.message.text, derived);
  assert.equal(finished.message.provenance.externalCalls, 0);
  assert.equal(simulatorCalls, 1);

  const ready = await json(owner, "GET", own, 200);
  const { preview: share } = await json(owner, "POST", `${own}/previews/share`, 201, {
    expectedRevision: ready.conversation.revision,
    draftRevision: ready.draft.revision,
    includeTitle: false,
    messageIds: [chosenMessage.id],
    attachmentIds: [chosenFile.id],
    excerpts: [],
  });
  const sharePath = `${own}/previews/${share.id}`;
  const privateWitnesses = [
    privateTitle,
    privateTranscript,
    privateAttachment.name,
    privateAttachment.text,
    derived,
    hiddenMessage.id,
    hiddenFile.id,
    finished.id,
    inference.id,
    inference.sha256,
  ];
  function excludesPrivate(raw) {
    for (const witness of privateWitnesses) assert.equal(raw.includes(witness), false);
  }
  excludesPrivate(share.canonicalJson);
  for (const [cookie, privateParent] of [
    [teammate, own],
    [administrator, own],
    [outsider, own],
    [outsider, `${otherWorkshop}/${ownerConversation.id}`],
  ]) {
    for (const path of [
      own,
      hiddenFilePath,
      inferencePath,
      sharePath,
      tracePath,
      `${tracePath}/wait`,
    ])
      await hidden(cookie, path.replace(own, privateParent));
  }
  // Replacing the parent ID with a conversation the actor owns cannot recover child resources.
  for (const path of [hiddenFilePath, inferencePath, sharePath, tracePath])
    await hidden(teammate, path.replace(own, teammateOwn));
  await denied(teammate, "POST", `${sharePath}/confirm`, 404, "NOT_FOUND", {
    sha256: share.sha256,
  });

  const source = {
    kind: "workshop",
    conversationId: ownerConversation.id,
    previewId: share.id,
    sha256: share.sha256,
  };
  const prepareSubmission = () => ({ requestKey: randomUUID(), source });
  const previews = `${shared}/submission-previews`;
  await denied(owner, "POST", previews, 409, "SUBMISSION_STALE", prepareSubmission());
  await json(owner, "POST", `${sharePath}/confirm`, 200, { sha256: share.sha256 });
  await denied(teammate, "POST", previews, 404, "NOT_FOUND", prepareSubmission());
  const { preview: submission } = await json(owner, "POST", previews, 201, prepareSubmission());
  const confirmSubmission = `${previews}/${submission.id}/confirm`;
  const submit = () => ({
    requestKey: randomUUID(),
    previewId: submission.id,
    sha256: submission.sha256,
  });
  await denied(teammate, "POST", confirmSubmission, 404, "NOT_FOUND", {
    sha256: submission.sha256,
  });
  await denied(owner, "POST", `${shared}/requests`, 409, "SUBMISSION_STALE", submit());
  assert.deepEqual((await json(teammate, "GET", `${shared}/requests`, 200)).requests, []);
  await json(owner, "POST", confirmSubmission, 200, { sha256: submission.sha256 });
  const { request } = await json(owner, "POST", `${shared}/requests`, 201, submit());
  const sharedPath = `${shared}/requests/${request.id}`;
  const otherPath = `${otherShared}/requests/${request.id}`;

  for (const cookie of [teammate, administrator]) {
    const visible = (await json(cookie, "GET", sharedPath, 200)).request;
    assert.deepEqual(visible.packet, JSON.parse(share.canonicalJson));
    assert.equal(visible.packet.title, null);
    assert.deepEqual(
      visible.packet.messages.map(({ text }) => text),
      [sharedTranscript],
    );
    assert.deepEqual(
      visible.packet.attachments.map(({ text }) => text),
      [sharedAttachment.text],
    );
    excludesPrivate(JSON.stringify(visible));

    const exported = await call(cookie, "POST", `${sharedPath}/export`, {
      expectedRevision: request.revision,
    });
    assert.equal(exported.status, 200);
    assert.equal(exported.headers.get("cache-control"), "private, no-store");
    const raw = await exported.text();
    excludesPrivate(raw);
    for (const id of [ownerConversation.id, chosenMessage.id, chosenFile.id]) {
      assert.equal(raw.includes(id), false);
    }
    const { payload } = JSON.parse(raw);
    assert.deepEqual(payload, {
      ...draft,
      title: null,
      messages: [{ role: "user", text: sharedTranscript, sha256: hash(sharedTranscript) }],
      sources: [],
      attachments: [
        {
          name: sharedAttachment.name,
          mediaType: "text/plain",
          byteLength: Buffer.byteLength(sharedAttachment.text),
          text: sharedAttachment.text,
          sha256: hash(sharedAttachment.text),
        },
      ],
    });
    await hidden(cookie, own);
    await hidden(cookie, `${own}/attachments/${chosenFile.id}`);
    await hidden(cookie, tracePath);
  }
  for (const path of [sharedPath, otherPath]) {
    await hidden(outsider, path);
    await denied(outsider, "POST", `${path}/export`, 404, "NOT_FOUND", {
      expectedRevision: request.revision,
    });
  }

  // COLLAB17 (CLR-B11): revoking a shared file blocks the request instead of freezing it. Only
  // the current detail, the revision payload and the export stay refused; the team can cancel,
  // read the handover, drop the file in a new revision and replan.
  const drafted = await json(owner, "GET", own, 200);
  await json(owner, "PUT", `${own}/draft`, 200, {
    ...draft,
    impacts: "A second request shares the same file",
    expectedRevision: drafted.draft.revision,
  });
  const current = await json(owner, "GET", own, 200);
  const { preview: reshare } = await json(owner, "POST", `${own}/previews/share`, 201, {
    expectedRevision: current.conversation.revision,
    draftRevision: current.draft.revision,
    includeTitle: false,
    messageIds: [chosenMessage.id],
    attachmentIds: [chosenFile.id],
    excerpts: [],
  });
  await json(owner, "POST", `${own}/previews/${reshare.id}/confirm`, 200, {
    sha256: reshare.sha256,
  });
  const { preview: second } = await json(owner, "POST", previews, 201, {
    requestKey: randomUUID(),
    source: { ...source, previewId: reshare.id, sha256: reshare.sha256 },
  });
  await json(owner, "POST", `${previews}/${second.id}/confirm`, 200, { sha256: second.sha256 });
  const { request: cancellable } = await json(owner, "POST", `${shared}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: second.id,
    sha256: second.sha256,
  });
  const cancellablePath = `${shared}/requests/${cancellable.id}`;
  const command = (view, fields) => ({
    requestKey: randomUUID(),
    expectedVersion: view.version,
    ...fields,
  });
  let view = request;
  async function change(method, route, fields, label, cookie = owner) {
    const response = await call(cookie, method, `${sharedPath}/${route}`, command(view, fields));
    assert.equal(response.status, method === "POST" ? 201 : 200, label);
    view = (await response.json()).request;
    return view;
  }
  const tasks = (key) => ({
    format: "e3-plan-v1",
    tasks: [
      { key, title: key, deliverable: "A local result", criteria: ["Simulated"], dependencies: [] },
    ],
  });
  // REVOKED-06 (L6-R3b): the plan is approved before the revocation, so only the revoked
  // content can refuse the admission below.
  await change("PUT", "triage", { channel: "application", risk: "low", priority: 3 }, "REVOKED-06");
  // D16: e, a manager who does not write the plan, sets its rule.
  const ruleManager = await login(identities.e);
  await asRuleManager(pool, projects.a, identities.e.id, () =>
    change(
      "PUT",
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
      "REVOKED-06",
      ruleManager,
    ),
  );
  await change("PUT", "plan", { plan: tasks("approved") }, "REVOKED-06");
  const approvedBasis = view.approvalBasisHash;
  await change(
    "POST",
    "decisions",
    { basisHash: approvedBasis, choice: "approve", comment: "Approve before the revocation" },
    "REVOKED-06 approval before the revocation",
    teammate,
  );
  assert.equal(view.taskEligibility[0].canAdmit, true, "REVOKED-06 control: not admissible");
  await json(owner, "DELETE", `${own}/attachments/${chosenFile.id}`, 200);
  for (const path of [sharedPath, cancellablePath]) {
    // L6-RES-UI: the detail is the redacted recovery view; the revision and export still refuse.
    const { request: redacted } = await json(teammate, "GET", path, 200);
    assert.deepEqual([redacted.packetAvailable, redacted.packet], [false, null], "REVOKED-00");
    excludesPrivate(JSON.stringify(redacted));
    assert.equal(JSON.stringify(redacted).includes(sharedAttachment.text), false, "REVOKED-00");
    await denied(teammate, "GET", `${path}/revisions/1`, 409, "CONTENT_UNAVAILABLE");
    await denied(teammate, "POST", `${path}/export`, 409, "CONTENT_UNAVAILABLE", {
      expectedRevision: 1,
    });
  }
  // The approval stays current; the admission meets only the revoked content (CONTEXT_STALE).
  const approvedRun = await call(teammate, "POST", `${sharedPath}/tasks/approved/runs`, {
    ...command(view, {}),
    planRevision: view.plan.revision,
    basisHash: approvedBasis,
  });
  assert.deepEqual(
    [approvedRun.status, (await approvedRun.json()).error?.code],
    [409, "REVISION_CONFLICT"],
    "REVOKED-06 an approved admission passed on the revoked revision",
  );
  const revoked = (response, label) => {
    assert.equal(response.packetAvailable, false, label);
    assert.equal(response.packet, null, label);
    excludesPrivate(JSON.stringify(response));
    assert.equal(JSON.stringify(response).includes(sharedAttachment.text), false, label);
    return response;
  };
  const cancelResponse = await call(owner, "POST", `${cancellablePath}/cancel`, {
    ...command(cancellable, {}),
  });
  assert.equal(cancelResponse.status, 200, "REVOKED-01 a revoked file prevented cancellation");
  const cancelled = revoked((await cancelResponse.json()).request, "REVOKED-01");
  assert.equal(cancelled.state, "cancelled");

  await change("PUT", "triage", { channel: "application", risk: "low", priority: 2 }, "REVOKED-02");
  revoked(await change("PUT", "plan", { plan: tasks("stale") }, "REVOKED-02 replan refused"));
  assert.deepEqual(view.taskEligibility[0].blockedReasons.includes("CONTEXT_STALE"), true);
  // REVOKED-06: a new decision on the revoked revision is refused as well.
  const staleVote = await call(teammate, "POST", `${sharedPath}/decisions`, {
    ...command(view, {}),
    basisHash: view.approvalBasisHash,
    choice: "approve",
    comment: "Approve the revoked revision",
  });
  assert.deepEqual(
    [staleVote.status, (await staleVote.json()).error?.code],
    [409, "REVISION_CONFLICT"],
    "REVOKED-06 a decision was recorded on the revoked revision",
  );
  const { rows: written } = await pool.query(
    `SELECT (SELECT count(*)::int FROM workflow_decisions WHERE request_id=$1) AS votes,
            (SELECT count(*)::int FROM workflow_runs WHERE request_id=$1) AS runs`,
    [request.id],
  );
  // Only the approval cast before the revocation exists.
  assert.deepEqual(written, [{ votes: 1, runs: 0 }], "REVOKED-06 a refused command left a row");
  const handoverView = await call(teammate, "GET", `${sharedPath}/tasks/stale/handover`);
  assert.equal(handoverView.status, 200, "REVOKED-03 a revoked file hid the handover view");
  assert.equal((await handoverView.json()).status, "not_required");
  const amended = await change(
    "PUT",
    "revision",
    { title: "Shared request without the revoked file", ...draft },
    "REVOKED-04 a revision could not drop the revoked file",
  );
  assert.equal(amended.revision, 2);
  assert.equal(amended.packetAvailable, true);
  assert.deepEqual(amended.packet.attachments, []);
  assert.deepEqual(
    amended.packet.messages.map(({ text }) => text),
    [sharedTranscript],
  );
  assert.deepEqual((await json(teammate, "GET", sharedPath, 200)).request.packet, amended.packet);
  await change("PUT", "plan", { plan: tasks("fresh") }, "REVOKED-05 replan after revision");
  // D16: the rule e set before the first plan still governs the replan and names b.
  assert.deepEqual(view.decisionRule.rule.reviewerIds, [identities.b.id], "REVOKED-05");
  view = (
    await json(teammate, "POST", `${sharedPath}/decisions`, 201, {
      ...command(view, {}),
      basisHash: view.approvalBasisHash,
      choice: "approve",
      comment: "Approve the revision without the revoked file",
    })
  ).request;
  const { run } = await json(teammate, "POST", `${sharedPath}/tasks/fresh/runs`, 202, {
    ...command(view, {}),
    planRevision: view.plan.revision,
    basisHash: view.approvalBasisHash,
  });
  const deadline = performance.now() + 10000;
  let settled;
  do {
    settled = (await json(teammate, "GET", `${sharedPath}/runs/${run.id}`, 200)).run;
    if (settled.state !== "queued" && settled.state !== "running") break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (performance.now() < deadline);
  assert.equal(settled.state, "simulated", "REVOKED-05 the replanned task did not run");

  // COLLAB02 (CLR-B15): P/Q resource-ID substitution. The outsider holds every workflow right in
  // Q, so the Q gate passes and only the project-scoped lookup can refuse P's identifiers.
  await pool.query(
    `INSERT INTO project_capabilities(project_id,user_id,capability)
       SELECT $1,$2,c FROM unnest($3::text[]) c ON CONFLICT DO NOTHING`,
    [
      projects.b,
      identities.d.id,
      [
        "project.submit_requests",
        "project.manage_workflow",
        "project.review_plans",
        "project.admit_recipe",
      ],
    ],
  );
  const { preview: adrDraft } = await json(owner, "POST", previews, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      target: { kind: "unqualified" },
      title: "Record the confirmation decision",
      objective: "Keep the keyboard decision traceable",
      result: "An architecture record",
      criteria: ["Name the decided key"],
      impacts: "",
    },
  });
  await json(owner, "POST", `${previews}/${adrDraft.id}/confirm`, 200, { sha256: adrDraft.sha256 });
  const { request: adr } = await json(owner, "POST", `${shared}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: adrDraft.id,
    sha256: adrDraft.sha256,
  });
  const adrPath = `${shared}/requests/${adr.id}`;
  const architect = await json(owner, "PUT", `${adrPath}/triage`, 200, {
    requestKey: randomUUID(),
    expectedVersion: adr.version,
    channel: "architecture",
    risk: "low",
    priority: 1,
  });
  const document = `/api/e6/projects/${projects.a}/requests/${adr.id}/document`;
  const architecture = {
    kind: "adr",
    task: { requestId: request.id, planRevision: view.plan.revision, taskKey: "fresh" },
    code: { commitSha: "a".repeat(40), path: "docs/adr/0001-confirm.md" },
  };
  const recorded = await json(owner, "POST", document, 200, {
    requestKey: randomUUID(),
    expectedVersion: 0,
    expectedRequestVersion: architect.request.version,
    kind: "draft",
    text: "Confirm with Enter.",
    architecture,
  });
  const result = `/api/e5/projects/${projects.a}/requests/${request.id}`;
  const registry = `/api/e6/projects/${projects.a}/requests/${request.id}`;
  const { candidate } = await json(teammate, "GET", result, 200);
  const runPath = `${sharedPath}/runs/${run.id}`;
  const budgetPath = `${runPath}/budget-reconciliations`;
  const handoverPath = `${sharedPath}/tasks/fresh/handover`;
  const reads = [
    runPath,
    budgetPath,
    `${sharedPath}/plans/${view.plan.revision}`,
    `${sharedPath}/revisions/2`,
    handoverPath,
    document,
    `${document}/revisions/1`,
    result,
    `${result}/captures/candidate?candidateSha256=${candidate.sha256}`,
    `${result}/diff?candidateSha256=${candidate.sha256}`,
    registry,
    `${registry}/captures/first`,
  ];
  const substitute = (path) => path.replace(`/projects/${projects.a}/`, `/projects/${projects.b}/`);
  const substitutions = [];
  const label = (path) =>
    path
      .replace(/=[0-9a-f]{64}/, "=:sha")
      .replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, ":id");
  for (const path of reads) {
    const response = await call(teammate, "GET", path);
    assert.equal(response.status, 200, `SUBST-00 control ${path}`);
    await response.arrayBuffer();
    await hidden(outsider, path);
    const q = await call(outsider, "GET", substitute(path));
    assert.equal(q.status, 404, `SUBST-01 Q substitution answered ${substitute(path)}`);
    const refusal = await q.json();
    assert.deepEqual(Object.keys(refusal), ["error"]);
    assert.equal(refusal.error.code, "NOT_FOUND");
    denials += 1;
    substitutions.push(label(path));
  }
  const { position } = await json(teammate, "GET", budgetPath, 200);
  const handover = await json(teammate, "GET", handoverPath, 200);
  const writes = [
    [`${runPath}/cancel`, { requestKey: randomUUID() }],
    [
      budgetPath,
      {
        kind: "observed_cost",
        requestKey: randomUUID(),
        expectedPositionHash: position.positionHash,
        amountCents: 0,
        evidenceSha256: hash("outsider"),
        evidenceRef: "outsider",
      },
    ],
    [
      handoverPath,
      {
        requestKey: randomUUID(),
        expectedVersion: handover.requestVersion,
        planRevision: view.plan.revision,
        basisHash: view.approvalBasisHash,
        predecessorRunId: run.id,
        successorId: identities.d.id,
      },
    ],
    [
      document,
      {
        requestKey: randomUUID(),
        expectedVersion: recorded.version,
        expectedRequestVersion: recorded.requestVersion,
        kind: "draft",
        text: "Outsider text",
        architecture,
      },
    ],
  ];
  for (const [path, body] of writes) {
    await denied(outsider, "POST", path, 404, "NOT_FOUND", body);
    await denied(outsider, "POST", substitute(path), 404, "NOT_FOUND", body);
    substitutions.push(`POST ${label(path)}`);
  }
  assert.equal((await json(teammate, "GET", runPath, 200)).run.state, "simulated");
  assert.deepEqual((await json(teammate, "GET", budgetPath, 200)).records, []);
  assert.equal((await json(teammate, "GET", document, 200)).version, recorded.version);
  const register = (project) => `/api/e6/projects/${project}/architecture-register`;
  assert.deepEqual(
    (await json(teammate, "GET", register(projects.a), 200)).items.map(
      ({ requestId }) => requestId,
    ),
    [adr.id],
  );
  await hidden(outsider, register(projects.a));
  assert.deepEqual(await json(outsider, "GET", register(projects.b), 200), {
    items: [],
    nextAfter: null,
  });

  return {
    level: "LOCAL",
    case: "COLLAB02",
    scope: "Private E2 workshop and explicit E3 sharing, PostgreSQL and loopback HTTP",
    observed: {
      independentWorkshopLists: 4,
      scopedDeniedRequests: denials,
      privateArtifactAndDerivedTrace: "owner only",
      explicitApproval: "E2 selection and E3 submission",
      sharedSelectionPerReader: { messages: 1, attachments: 1, privateTraces: 0 },
      sharingGrantedNoAccessToOriginal: true,
      resourceIdSubstitution: {
        outsiderRightsInQ: "read, submit, manage workflow, review, admit",
        refusedInPAndQ: substitutions,
        architectureRegisterInQ: "empty",
      },
      localSimulationCalls: simulatorCalls,
      externalCalls: finished.message.provenance.externalCalls,
    },
  };
}

const receipt = await runForgeLab("private-context", exercise);
process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`);
