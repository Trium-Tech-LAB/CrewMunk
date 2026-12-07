import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildApp, buildGalleryRecoveryApp } from "../../apps/api/dist/app.js";
import {
  readExecutionDrain,
  setExecutionDrain,
} from "../../apps/api/dist/execution-maintenance.js";
import { createFixtureE3 } from "../../apps/api/dist/fixture-e3.js";
import { openGallery } from "../../apps/api/dist/local-gallery/gallery.js";
import { prepareLocalGallery } from "../../apps/api/dist/local-gallery/routes.js";
import { SnapshotStore } from "../../apps/api/dist/workflow/storage.js";
import {
  E3SubmissionPayloadSchema,
  E5ResultResponseSchema,
  E6RegistryResponseSchema,
} from "../../packages/contracts/dist/index.js";
import {
  WORKFLOW_QUEUE,
  WORKFLOW_QUEUE_SCHEMA,
  enqueueWorkflow,
  hashCanonical,
  initializeWorkflowQueue,
  workflowBoss,
} from "../../packages/domain/dist/index.js";
import { ROOT, availablePort } from "../e2/run.mjs";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const origins = { apiOrigin: "http://127.0.0.1:3203", webOrigin: "http://127.0.0.1:4175" };
const galleryFiles = {
  first: [
    "manifest.json",
    "base.html",
    "base.png",
    "candidate.html",
    "candidate.png",
    "candidate.diff",
  ],
  corrected: ["manifest.json", "candidate.html", "candidate.png", "candidate.diff"],
};

function item(path, bytes) {
  return {
    path,
    sha256: sha256(bytes),
    byteLength: bytes.length,
    content: bytes.toString("base64"),
  };
}

function readItem(entry) {
  const bytes = Buffer.from(entry.content, "base64");
  assert.equal(bytes.length, entry.byteLength);
  assert.equal(sha256(bytes), entry.sha256);
  return bytes;
}

async function installGallery(root, entries) {
  mkdirSync(root, { mode: 0o700 });
  const names = Object.entries(galleryFiles).flatMap(([directory, files]) =>
    files.map((filename) => `${directory}/${filename}`),
  );
  assert.deepEqual(
    entries.map((entry) => entry.path),
    names,
  );
  for (const directory of Object.keys(galleryFiles))
    mkdirSync(join(root, directory), { mode: 0o700 });
  for (const entry of entries)
    writeFileSync(join(root, entry.path), readItem(entry), { mode: 0o600, flag: "wx" });
  const first = await openGallery(join(root, "first"));
  const corrected = await openGallery(join(root, "corrected"), first);
  return { first, corrected };
}

function sourceGallery() {
  return Object.entries(galleryFiles).flatMap(([directory, files]) =>
    files.map((filename) =>
      item(
        `${directory}/${filename}`,
        readFileSync(
          join(ROOT, "quality", directory === "first" ? "e5" : "e6", "gallery", filename),
        ),
      ),
    ),
  );
}

function apiCalls(app) {
  return async (status, method, url, cookie, payload) => {
    const response = await app.inject({
      method,
      url,
      headers: {
        origin: origins.webOrigin,
        "x-crewmunk-csrf": "1",
        "x-crewmunk-project-representation": "2",
        ...(cookie && { cookie }),
      },
      ...(payload && { payload }),
    });
    assert.equal(response.statusCode, status, `${method} ${url.split("/").at(-1)}`);
    return response;
  };
}

async function loginSessions(call, accounts) {
  const sessions = await Promise.all(
    accounts.map(async ({ id, email, password }) => {
      const login = await call(200, "POST", "/api/e1/login", undefined, { email, password });
      assert.ok(login.json().user.id === id, "Identité authentifiée inattendue.");
      const cookies = login.headers["set-cookie"];
      assert.ok(cookies);
      return [cookies]
        .flat()
        .map((value) => value.split(";", 1)[0])
        .join("; ");
    }),
  );
  assert.equal(new Set(sessions).size, accounts.length);
  return sessions;
}

async function closeSessions(call, sessions) {
  await Promise.all(sessions.map((cookie) => call(200, "POST", "/api/e1/logout", cookie, {})));
}

async function assertNoSessions(pool) {
  const { rows } = await pool.query("SELECT NOT EXISTS (SELECT 1 FROM session) AS empty");
  assert.equal(rows[0]?.empty, true);
}

async function readProjectAccess(call, projectId, sessions) {
  const path = `/api/e1/projects/${projectId}`;
  return Promise.all(
    sessions.map(async (cookie) => {
      const { project } = (await call(200, "GET", path, cookie)).json();
      assert.ok(project.id === projectId, "Projet différent du projet restauré.");
      return project.capabilities;
    }),
  );
}

function galleryRoutes({ projectId, requestId }) {
  const project = `projects/${projectId}`;
  const request = `${project}/requests/${requestId}`;
  return { result: `/api/e5/${request}`, registry: `/api/e6/${request}` };
}

function readbackDigest(response, flags, recovery) {
  const payload = { ...response };
  for (const flag of flags) {
    if (recovery) assert.equal(payload[flag], false, `Commande de galerie active : ${flag}`);
    delete payload[flag];
  }
  return hashCanonical(payload);
}

async function readAcceptedGallery(call, subject, gallery, sessions, accounts, recovery = false) {
  const { result, registry } = galleryRoutes(subject);
  const [author, reviewer, decider] = accounts;
  const candidateSha256 = gallery.corrected.candidate.sha256;
  const query = `?candidateSha256=${candidateSha256}`;
  const artifacts = [
    [`${registry}/captures/first`, await gallery.first.capture("candidate")],
    [`${registry}/captures/corrected`, await gallery.corrected.capture("candidate")],
    [`${result}/captures/candidate${query}`, await gallery.corrected.capture("candidate")],
    [`${result}/diff${query}`, await gallery.corrected.diff()],
  ].map(([path, bytes]) => [path, sha256(bytes)]);
  return Promise.all(
    sessions.map(async (cookie) => {
      const evidence = E5ResultResponseSchema.parse(
        (await call(200, "GET", result, cookie)).json(),
      );
      const state = E6RegistryResponseSchema.parse(
        (await call(200, "GET", registry, cookie)).json(),
      );
      assert.equal(evidence.requestRevision, 2);
      assert.equal(evidence.decision.valid, true);
      assert.equal(evidence.decision.outcome, "accepted");
      assert.equal(evidence.decision.actorId, decider.id);
      assert.equal(evidence.proof.status, "passed");
      assert.equal(evidence.proof.actorId, reviewer.id);
      assert.equal(evidence.candidate.sha256, candidateSha256);
      assert.equal(state.current, "corrected");
      assert.equal(state.first.sha256, gallery.first.candidate.sha256);
      assert.equal(state.corrected.sha256, candidateSha256);
      assert.equal(state.fingerprint, evidence.fingerprint);
      assert.equal(state.expectedVersion, evidence.expectedVersion);
      assert.equal(state.firstCorrection.outcome, "correction_requested");
      assert.equal(state.firstCorrection.actorId, decider.id);
      assert.equal(state.staleProof.status, "failed");
      assert.equal(state.staleProof.actorId, reviewer.id);
      assert.equal(state.firstAnnotation.target, "instructions");
      assert.equal(state.firstAnnotation.actorId, author.id);
      assert.equal(state.annotationTargetMissing, true);
      assert.equal(state.mandateHistory[0].reviewerId, reviewer.id);
      assert.equal(state.mandateHistory[0].deciderId, decider.id);
      const observed = {
        fingerprint: evidence.fingerprint,
        resultSha256: readbackDigest(
          evidence,
          ["canAnnotate", "canReview", "canDecide", "canAccept"],
          recovery,
        ),
        registrySha256: readbackDigest(
          state,
          ["canSelectCorrected", "canManageMandates"],
          recovery,
        ),
        artifactSha256: [],
      };
      for (const [path, digest] of artifacts) {
        const response = await call(200, "GET", path, cookie);
        const observedDigest = sha256(response.rawPayload);
        assert.equal(observedDigest, digest);
        observed.artifactSha256.push(observedDigest);
      }
      return observed;
    }),
  );
}

async function acceptCandidate(call, fixture, gallery, [a, b, c]) {
  const projectId = fixture.projects.a;
  const requests = `/api/e3/projects/${projectId}`;
  const fields = {
    title: "Sélection de photos à restaurer",
    objective: "Choisir plusieurs photos au clavier.",
    result: "La consigne et les cases restent synchronisées.",
    criteria: ["La sélection fonctionne au clavier."],
    impacts: "",
  };
  const target = {
    kind: "verified_screen",
    route: gallery.first.config.route,
    ...gallery.first.config.base,
  };
  const { preview } = (
    await call(201, "POST", `${requests}/submission-previews`, a, {
      requestKey: randomUUID(),
      source: { kind: "direct", ...fields, target },
    })
  ).json();
  await call(200, "POST", `${requests}/submission-previews/${preview.id}/confirm`, a, {
    sha256: preview.sha256,
  });
  const { request } = (
    await call(201, "POST", `${requests}/requests`, a, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    })
  ).json();
  assert.deepEqual(request.target, target);
  const requestPath = `${requests}/requests/${request.id}`;
  const { request: revised } = (
    await call(200, "PUT", `${requestPath}/revision`, a, {
      requestKey: randomUUID(),
      expectedVersion: request.version,
      ...fields,
      criteria: [...fields.criteria, "La version corrigée retire la consigne obsolète."],
    })
  ).json();
  assert.equal(revised.revision, 2);
  assert.deepEqual(revised.target, target);
  const subject = { projectId, requestId: request.id, target };
  const { registry, result } = galleryRoutes(subject);
  const basis = async (cookie) => {
    const { expectedVersion, fingerprint } = (await call(200, "GET", registry, cookie)).json();
    return { requestKey: randomUUID(), expectedVersion, fingerprint };
  };
  const reviewerId = fixture.identities.b.id;
  const deciderId = fixture.identities.c.id;
  await call(200, "PUT", `${registry}/mandates`, a, {
    ...(await basis(a)),
    reviewerId,
    deciderId,
  });
  await call(200, "POST", `${result}/annotation`, a, {
    requestKey: randomUUID(),
    expectedVersion: revised.version,
    comment: "Cette consigne doit disparaître.",
    target: "instructions",
  });
  await call(200, "POST", `${result}/review`, b, {
    ...(await basis(b)),
    status: "failed",
    notes: "La consigne initiale est encore affichée.",
  });
  await call(200, "POST", `${result}/decision`, c, {
    ...(await basis(c)),
    outcome: "correction_requested",
    note: "Enlever la consigne obsolète.",
  });
  const selected = (await call(200, "POST", `${registry}/candidate`, a, await basis(a))).json();
  assert.equal(selected.current, "corrected");
  await call(200, "POST", `${result}/review`, b, {
    ...(await basis(b)),
    status: "passed",
    notes: "La consigne a disparu. Sélection vérifiée.",
  });
  await call(200, "POST", `${result}/decision`, c, {
    ...(await basis(c)),
    outcome: "accepted",
    note: "La correction satisfait les deux critères.",
  });
  return subject;
}

async function enqueueWitness(pool, jobId) {
  const boss = workflowBoss(pool);
  try {
    await boss.start({ attempts: 1 });
    const client = await pool.connect();
    try {
      await enqueueWorkflow(boss, client, jobId, 0);
    } finally {
      client.release();
    }
  } finally {
    await boss.stop({ graceful: true, timeout: 5000, close: false });
  }
}

async function snapshotItems(reader, store, target) {
  const { rows } = await reader.query(
    `SELECT file_id::text AS id, sha256, byte_length AS "byteLength"
       FROM workflow_submission_previews
     UNION SELECT file_id::text AS id, file_hash, file_bytes FROM workflow_request_revisions
     ORDER BY id`,
  );
  assert.equal(rows.length, 2);
  assert.deepEqual(
    rows.map(({ id }) => id),
    (await store.ownedIds()).sort(),
  );
  const entries = [];
  for (const { id, sha256: expected, byteLength } of rows) {
    const bytes = Buffer.from(await store.readVerified(id, expected, byteLength));
    const payload = E3SubmissionPayloadSchema.parse(JSON.parse(bytes));
    assert.deepEqual(payload.target, target);
    entries.push(item(id, bytes));
  }
  return entries;
}

async function inspectWorkflow(pool, store, subject, gallery) {
  const client = await pool.connect();
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const { rows } = await client.query(
      `SELECT jsonb_build_object(
        'request', to_jsonb(r),
        'revisions', (SELECT jsonb_agg(to_jsonb(v) ORDER BY v.revision)
                      FROM workflow_request_revisions v WHERE v.request_id=r.id),
        'preview', (SELECT to_jsonb(p) FROM workflow_submission_previews p
                   WHERE p.id=r.source_preview_id),
        'events', (SELECT jsonb_agg(to_jsonb(e) ORDER BY e.sequence)
                   FROM e5_local_gallery_events e WHERE e.request_id=r.id),
        'selection', (SELECT to_jsonb(s) FROM e6_local_gallery_selections s
                      WHERE s.request_id=r.id),
        'mandates', (SELECT jsonb_agg(to_jsonb(m) ORDER BY m.revision)
                     FROM e6_local_gallery_mandates m WHERE m.request_id=r.id),
        'roles', (SELECT jsonb_agg(to_jsonb(w) ORDER BY w.user_id,w.role)
                  FROM workflow_role_assignments w WHERE w.project_id=r.project_id),
        'authorities', (SELECT jsonb_agg(to_jsonb(p) ORDER BY p.user_id,p.capability)
                        FROM project_capabilities p WHERE p.project_id=r.project_id),
        'generations', (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.user_id)
                        FROM workflow_authority_versions a WHERE a.project_id=r.project_id),
        'members', (SELECT jsonb_agg(pm.user_id ORDER BY pm.user_id)
                    FROM project_memberships pm WHERE pm.project_id=r.project_id),
        'draining', (SELECT draining FROM execution_maintenance WHERE singleton),
        'job', (SELECT jsonb_build_object('state',state,'retryCount',retry_count,
                  'startedAt',started_on,'completedAt',completed_on)
                FROM ${WORKFLOW_QUEUE_SCHEMA}.job WHERE id=$3 AND name=$4)
      ) AS state FROM workflow_requests r WHERE r.id=$1 AND r.project_id=$2`,
      [subject.requestId, subject.projectId, subject.jobId, WORKFLOW_QUEUE],
    );
    assert.equal(rows.length, 1);
    const { state } = rows[0];
    assert.deepEqual(
      state.revisions.map(({ revision }) => revision),
      [1, 2],
    );
    assert.deepEqual(state.preview.source.target, subject.target);
    assert.equal(state.selection.first_manifest, gallery.first.identity);
    assert.equal(state.selection.corrected_manifest, gallery.corrected.identity);
    assert.deepEqual(
      state.events.map(({ kind }) => kind),
      ["annotation", "review", "decision", "review", "decision"],
    );
    assert.equal(state.events.at(-1).basis, subject.acceptedFingerprint);
    assert.equal(state.events.at(-1).data.outcome, "accepted");
    assert.equal(state.mandates.length, 1);
    assert.equal(state.draining, true);
    assert.deepEqual(state.job, {
      state: "created",
      retryCount: 0,
      startedAt: null,
      completedAt: null,
    });
    const blobs = await snapshotItems(client, store, subject.target);
    await client.query("COMMIT");
    return { stateSha256: sha256(JSON.stringify(state)), blobs };
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export async function captureAcceptedWorkflow(stateRoot, resource, pool) {
  const artifactRoot = join(stateRoot, "workflow");
  const fixturePath = join(stateRoot, "fixture.json");
  const galleryRoot = join(stateRoot, "gallery");
  const galleryAssets = sourceGallery();
  const gallery = await installGallery(galleryRoot, galleryAssets);
  mkdirSync(artifactRoot, { mode: 0o700 });
  const config = {
    databaseUrl: resource.handoff.databaseUrl,
    authSecret: resource.handoff.authSecret,
    ...origins,
    stateRoot,
    artifactRoot,
    fixturePath,
    simulationOnly: true,
  };
  await initializeWorkflowQueue(pool);
  const fixture = await createFixtureE3(config);
  const galleryOptions = await prepareLocalGallery({
    directory: join(galleryRoot, "first"),
    correctedDirectory: join(galleryRoot, "corrected"),
    fixturePath,
    port: await availablePort(),
  });
  rmSync(fixturePath);
  rmSync(join(stateRoot, "e2-fixture.json"));
  const app = buildApp(config, undefined, config, galleryOptions);
  const call = apiCalls(app);
  const accounts = ["a", "b", "c"].map((who) => fixture.identities[who]);
  let subject;
  let capabilities;
  let readback;
  try {
    const sessions = await loginSessions(call, accounts);
    subject = await acceptCandidate(call, fixture, gallery, sessions);
    readback = await readAcceptedGallery(call, subject, gallery, sessions, accounts);
    assert.equal(new Set(readback.map(({ fingerprint }) => fingerprint)).size, 1);
    subject.acceptedFingerprint = readback[0].fingerprint;
    capabilities = await readProjectAccess(call, subject.projectId, sessions);
    await closeSessions(call, sessions);
    await setExecutionDrain(pool, true);
    assert.equal((await readExecutionDrain(pool)).state, "drained");
  } finally {
    await app.close();
  }
  await assertNoSessions(pool);
  assert.equal(await availablePort(galleryOptions.port), galleryOptions.port);

  // Queue the test job after stopping the fixture's only consumer.
  subject.jobId = randomUUID();
  await enqueueWitness(pool, subject.jobId);
  const { stateSha256, blobs } = await inspectWorkflow(
    pool,
    new SnapshotStore(artifactRoot),
    subject,
    gallery,
  );
  return {
    workflow: { subject, stateSha256, blobs, galleryAssets },
    authentication: {
      accounts,
      capabilities,
      readback,
      outsider: fixture.identities.d,
      outsiderProjectId: fixture.projects.b,
      sourceSecretHash: sha256(config.authSecret),
    },
  };
}

export async function restoreAcceptedWorkflow(stateRoot, pool, backup) {
  const gallery = await installGallery(join(stateRoot, "gallery"), backup.galleryAssets);
  const artifactRoot = join(stateRoot, "workflow");
  mkdirSync(artifactRoot, { mode: 0o700 });
  const store = new SnapshotStore(artifactRoot);
  await store.init();
  for (const entry of backup.blobs) await store.put(entry.path, readItem(entry));
  const verifyUnchanged = async (currentPool = pool) => {
    const restored = await inspectWorkflow(currentPool, store, backup.subject, gallery);
    assert.equal(restored.stateSha256, backup.stateSha256);
    assert.deepEqual(restored.blobs, backup.blobs);
    return restored.stateSha256;
  };
  return { stateSha256: await verifyUnchanged(), verifyUnchanged };
}

export async function reauthenticateRestoredWorkflow(
  resource,
  pool,
  { accounts, capabilities, sourceSecretHash },
  { projectId, neighborId },
) {
  const authSecret = resource.handoff.authSecret;
  assert.ok(sha256(authSecret) !== sourceSecretHash, "Secret source réutilisé.");
  await assertNoSessions(pool);
  assert.notEqual(projectId, neighborId);
  assert.equal((await pool.query("SELECT 1 FROM projects WHERE id=$1", [neighborId])).rowCount, 1);
  const app = buildApp({ databaseUrl: resource.handoff.databaseUrl, authSecret, ...origins });
  const call = apiCalls(app);
  try {
    assert.equal((await call(503, "GET", "/storagez")).json().status, "not_configured");
    await call(401, "GET", "/api/e1/session");
    const sessions = await loginSessions(call, accounts);
    for (const [index, cookie] of sessions.entries()) {
      const { user } = (await call(200, "GET", "/api/e1/session", cookie)).json();
      assert.ok(user.id === accounts[index].id, "Session reliée au mauvais compte.");
      const denied = await call(404, "GET", `/api/e1/projects/${neighborId}`, cookie);
      assert.equal(denied.json().error.code, "NOT_FOUND");
    }
    const restored = await readProjectAccess(call, projectId, sessions);
    assert.deepEqual(restored, capabilities);
    assert.ok(restored[0].includes("project.manage_roles"));
    assert.ok(restored[1].includes("project.review_candidate"));
    assert.ok(restored[2].includes("project.accept_candidate"));
    assert.equal(app.server.listening, false);
    await closeSessions(call, sessions);
  } finally {
    await app.close();
  }
  await assertNoSessions(pool);
  return accounts.length;
}

async function assertEligibleWitness(pool, jobId) {
  const { rows } = await pool.query(
    `SELECT pg_try_advisory_xact_lock(hashtext('crewmunk-e3-worker-v1')) AS idle,
            EXISTS(SELECT 1 FROM ${WORKFLOW_QUEUE_SCHEMA}.job
                   WHERE id=$1 AND name=$2 AND state='created' AND retry_count=0
                     AND started_on IS NULL AND completed_on IS NULL
                     AND NOT blocked AND start_after<=${WORKFLOW_QUEUE_SCHEMA}.job_now()) AS eligible`,
    [jobId, WORKFLOW_QUEUE],
  );
  assert.equal(rows[0]?.idle, true, "Le verrou du worker est occupé.");
  assert.equal(rows[0]?.eligible, true, "Le job témoin n’est plus éligible.");
}

export async function inspectRestoredGallery(
  stateRoot,
  resource,
  pool,
  { accounts, outsider, outsiderProjectId, readback },
  subject,
  neighborId,
) {
  const { projectId, requestId, jobId } = subject;
  const { result, registry } = galleryRoutes(subject);
  const directory = join(stateRoot, "gallery", "first");
  const correctedDirectory = join(stateRoot, "gallery", "corrected");
  const fixturePath = join(stateRoot, "recovery-gallery-fixture.json");
  const port = await availablePort();
  const identities = {
    a: { id: accounts[0].id },
    b: { id: accounts[1].id },
    c: { id: accounts[2].id },
  };
  writeFileSync(fixturePath, JSON.stringify({ projects: { a: projectId }, identities }), {
    mode: 0o600,
    flag: "wx",
  });
  let gallery;
  try {
    gallery = await prepareLocalGallery({ directory, correctedDirectory, fixturePath, port });
  } finally {
    rmSync(fixturePath);
  }
  const config = {
    databaseUrl: resource.handoff.databaseUrl,
    authSecret: resource.handoff.authSecret,
    ...origins,
  };
  await assertNoSessions(pool);
  await assertEligibleWitness(pool, jobId);
  const app = buildGalleryRecoveryApp(config, gallery);
  const call = apiCalls(app);
  try {
    assert.equal(typeof app.listen, "undefined");
    await call(401, "GET", result);
    await call(401, "GET", registry);
    assert.equal(await availablePort(port), port);
    await assertEligibleWitness(pool, jobId);

    const [outsiderSession] = await loginSessions(call, [outsider]);
    await readProjectAccess(call, outsiderProjectId, [outsiderSession]);
    for (const path of [result, registry]) {
      const denied = await call(404, "GET", path, outsiderSession);
      assert.equal(denied.json().error.code, "NOT_FOUND");
    }
    await closeSessions(call, [outsiderSession]);
    const sessions = await loginSessions(call, accounts);
    for (const cookie of sessions) {
      await call(404, "GET", `/api/e5/projects/${neighborId}/requests/${requestId}`, cookie);
      await call(404, "GET", `/api/e6/projects/${neighborId}/requests/${requestId}`, cookie);
    }
    assert.deepEqual(
      await readAcceptedGallery(
        call,
        subject,
        { first: gallery.gallery, corrected: gallery.corrected },
        sessions,
        accounts,
        true,
      ),
      readback,
    );
    // Without a session, these routes would return 401 if they were registered.
    for (const [method, path] of [
      ["POST", `/api/e5/projects/${projectId}/preview`],
      ["POST", `${result}/preview`],
      ["GET", `/api/e5/preview/open/${"a".repeat(43)}`],
      ["POST", `${result}/annotation`],
      ["POST", `${result}/review`],
      ["POST", `${result}/decision`],
      ["PUT", `${registry}/mandates`],
      ["POST", `${registry}/candidate`],
      ["POST", `${registry}/preview/first`],
      ["GET", `/api/e6/projects/${projectId}/stream`],
      ["POST", `/api/e1/projects/${projectId}/invitations`],
      ["POST", "/api/e1/invitations/accept"],
      ["DELETE", `/api/e1/projects/${projectId}/members/${accounts[1].id}`],
      ["POST", `/api/e3/projects/${projectId}/requests/${requestId}/tasks/recover-witness/runs`],
    ]) {
      await call(404, method, path);
    }
    assert.equal(await availablePort(port), port);
    await assertEligibleWitness(pool, jobId);
    await closeSessions(call, sessions);
    for (const cookie of sessions) await call(401, "GET", "/api/e1/session", cookie);
  } finally {
    await app.close();
  }
  await assertNoSessions(pool);
  assert.equal(await availablePort(port), port);
  await assertEligibleWitness(pool, jobId);
  return {
    sessions: accounts.length,
    acceptanceAndHistoryIdentical: true,
    artifactByteChecks: readback.reduce(
      (total, { artifactSha256 }) => total + artifactSha256.length,
      0,
    ),
    anonymousAndCrossProjectDenied: true,
    outsiderDeniedOnKnownRequest: true,
    noMutationRoutesOrSse: true,
    noHttpOrPreviewListener: true,
    eligibleJobUnclaimed: true,
    sessionsRemoved: true,
  };
}
