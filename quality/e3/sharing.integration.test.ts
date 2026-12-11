import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { buildApp } from "../../apps/api/dist/app.js";
import { registerE1 } from "../../apps/api/dist/e1.js";
import { createFixtureBootstrap } from "../../apps/api/dist/fixture.js";
import { createApplicationServices } from "../../apps/api/dist/services.js";
import {
  registerWorkflowDocument,
  startMemoryIndexer,
} from "../../apps/api/dist/workflow/document.js";
import { hindsightIndex } from "../../apps/api/dist/workflow/memory-index.js";
import {
  E6ConventionRegisterResponseSchema,
  E6MemoryIndexResponseSchema,
  E6ReferenceExcerptLength,
  E6ReferenceHighlight,
  E6ReferenceSearchResponseSchema,
  canonicalJson,
} from "../../packages/contracts/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { readE3Context } from "./context.mjs";
const context = readE3Context(process.env.CREWMUNK_E3_CONTEXT_PATH);
const fixture = JSON.parse(readFileSync(context.fixturePath, "utf8"));
const { pool, db } = createDatabase(context.databaseUrl);
let app = Reflect.apply(buildApp, null, [
  context,
  { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
  { ...context, simulationOnly: true },
]);
let origin: string;
beforeAll(async () => {
  origin = await app.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await app.close();
  await pool.end();
});
async function call(
  cookie: string,
  method: string,
  url: string,
  body?: unknown,
  headers: Record<string, string> = {},
) {
  return fetch(origin + url, {
    method,
    headers: {
      cookie,
      origin: context.webOrigin,
      "x-crewmunk-csrf": "1",
      ...headers,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function login(person: { email: string; password: string }) {
  const r = await call("", "POST", "/api/e1/login", {
    email: person.email,
    password: person.password,
  });
  expect(r.status).toBe(200);
  return r.headers
    .getSetCookie()
    .map((s) => s.split(";", 1)[0])
    .join("; ");
}
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
it("F08 transmits only selected bytes and survives original session/preview expiry under fresh project ACL", async () => {
  const cookie = await login(fixture.identities.a);
  const p = fixture.projects.a;
  const e2 = `/api/e2/projects/${p}`;
  const e3 = `/api/e3/projects/${p}`;
  const created = await call(cookie, "POST", `${e2}/conversations`, {
    requestKey: randomUUID(),
    title: "Titre explicitement choisi",
  });
  expect(created.status).toBe(201);
  const { conversation } = await created.json();
  const C = `${e2}/conversations/${conversation.id}`;
  await call(cookie, "POST", `${C}/messages`, {
    requestKey: randomUUID(),
    expectedRevision: 1,
    text: "Historique non choisi",
  });
  const uploaded = await call(cookie, "POST", `${C}/attachments`, {
    name: "partage.txt",
    mediaType: "text/plain",
    base64: Buffer.from("Octets choisis 🧪").toString("base64"),
  });
  expect(uploaded.status).toBe(201);
  const { attachment } = await uploaded.json();
  const saved = await call(cookie, "PUT", `${C}/draft`, {
    expectedRevision: 1,
    objective: "Une modification choisie",
    result: "Une proposition",
    criteria: ["Recette locale"],
    impacts: "Aucun déploiement",
  });
  expect(saved.status).toBe(200);
  const state = await (await call(cookie, "GET", C)).json();
  const catalog = await (await call(cookie, "GET", `${e2}/sources`)).json();
  const source = catalog.sources.find((s: { status: string }) => s.status === "active");
  expect(!!source).toBe(true);
  const excerpt = { sourceId: source.sourceId, version: source.version, start: 0, end: 5 };
  const selection = {
    expectedRevision: state.conversation.revision,
    draftRevision: state.draft.revision,
    includeTitle: true,
    messageIds: [],
    attachmentIds: [attachment.id],
    excerpts: [excerpt],
  };
  const selectionHash = hash(canonicalJson(selection));
  await pool.query(
    `CREATE FUNCTION e3_qa_short_share() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.conversation_id='${conversation.id}'::uuid AND NEW.purpose='share' AND NEW.selection_hash='${selectionHash}' THEN NEW.expires_at=clock_timestamp()+interval '8 seconds'; END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_short_share BEFORE INSERT ON workshop_previews FOR EACH ROW EXECUTE FUNCTION e3_qa_short_share()`,
  );
  try {
    const prepared = await call(cookie, "POST", `${C}/previews/share`, selection);
    expect(prepared.status).toBe(201);
    const { preview: share } = await prepared.json();
    expect(
      (await call(cookie, "POST", `${C}/previews/${share.id}/confirm`, { sha256: share.sha256 }))
        .status,
    ).toBe(200);
    const submission = await call(cookie, "POST", `${e3}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "workshop",
        conversationId: conversation.id,
        previewId: share.id,
        sha256: share.sha256,
      },
    });
    expect(submission.status).toBe(201);
    const { preview } = await submission.json();
    const exact = JSON.parse(preview.canonicalJson);
    expect(hash(preview.canonicalJson)).toBe(preview.sha256);
    expect(exact.title).toBe("Titre explicitement choisi");
    expect(exact.packet.messages).toEqual([]);
    expect(exact.packet.attachments[0].text).toBe("Octets choisis 🧪");
    expect(exact.packet.sources).toHaveLength(1);
    expect(Array.from(exact.packet.sources[0].text)).toHaveLength(5);
    await call(cookie, "POST", `${e3}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const sent = await call(cookie, "POST", `${e3}/requests`, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    expect(sent.status).toBe(201);
    const { request } = await sent.json();
    // Only the test-owned INSERT deadline is accelerated; production E2 keeps ten minutes.
    // Expiry is judged on the DB clock, which a fresh container VM steps once by up to about
    // half a second some 30 s after boot (measured): the wait follows that clock, past one step.
    let remaining: number;
    do {
      remaining = (
        await pool.query(
          "SELECT (extract(epoch from (expires_at+interval '500 milliseconds'-clock_timestamp()))*1000)::float8 ms FROM workshop_previews WHERE id=$1",
          [share.id],
        )
      ).rows[0].ms;
      if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.ceil(remaining)));
    } while (remaining > 0);
    expect(
      (
        await pool.query(
          "SELECT expires_at<=clock_timestamp() expired FROM workshop_previews WHERE id=$1",
          [share.id],
        )
      ).rows[0].expired,
    ).toBe(true);
    await call(cookie, "POST", "/api/e1/logout", {});
    const nextSession = await login(fixture.identities.a);
    const stale = await call(nextSession, "POST", `${e3}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "workshop",
        conversationId: conversation.id,
        previewId: share.id,
        sha256: share.sha256,
      },
    });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("SUBMISSION_STALE");
    const snapshotRef = (
      await pool.query(
        "SELECT file_id,file_hash FROM workflow_request_revisions WHERE request_id=$1 AND revision=1",
        [request.id],
      )
    ).rows[0];
    const snapshotFile = path.join(context.artifactRoot, "blobs", snapshotRef.file_id);
    const attachmentFile = path.join(context.artifactRoot, "e2", "blobs", attachment.id);
    const snapshotBefore = hash(readFileSync(snapshotFile, "utf8"));
    const attachmentBefore = hash(readFileSync(attachmentFile, "utf8"));
    await app.close();
    app = Reflect.apply(buildApp, null, [
      context,
      { artifactRoot: path.join(context.artifactRoot, "e2"), simulationOnly: true },
      { ...context, simulationOnly: true },
    ]);
    origin = await app.listen({ host: "127.0.0.1", port: 0 });
    expect(hash(readFileSync(snapshotFile, "utf8")) === snapshotBefore).toBe(true);
    expect(hash(readFileSync(attachmentFile, "utf8")) === attachmentBefore).toBe(true);
    const reader = await login(fixture.identities.e);
    const shared = await call(reader, "GET", `${e3}/requests/${request.id}`);
    expect(shared.status).toBe(200);
    expect((await shared.json()).request.packet).toEqual(exact.packet);
    const email = `future-${randomUUID()}@example.invalid`;
    const password = randomUUID() + randomUUID();
    const boot = createFixtureBootstrap(db, context);
    const person = await boot.api.signUpEmail({
      body: { name: "Lecteur futur synthétique", email, password },
    });
    await pool.query("INSERT INTO organization_memberships VALUES($1,$2)", [
      fixture.organizationId,
      person.user.id,
    ]);
    await pool.query("INSERT INTO project_memberships VALUES($1,$2)", [p, person.user.id]);
    await pool.query("INSERT INTO project_capabilities VALUES($1,$2,'project.read')", [
      p,
      person.user.id,
    ]);
    const future = await login({ email, password });
    expect((await call(future, "GET", `${e3}/requests/${request.id}`)).status).toBe(200);
    await pool.query("UPDATE workshop_attachments SET revoked_at=clock_timestamp() WHERE id=$1", [
      attachment.id,
    ]);
    // L6-RES-UI: the detail is the redacted recovery view, without the revoked attachment.
    const revoked = await call(reader, "GET", `${e3}/requests/${request.id}`);
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).request).toMatchObject({ packetAvailable: false, packet: null });
  } finally {
    await pool.query(
      "DROP TRIGGER e3_qa_short_share ON workshop_previews; DROP FUNCTION e3_qa_short_share()",
    );
  }
});
it("E7-DATA-01 exports the approved shared selection and rechecks the current revision and access", async () => {
  const owner = await login(fixture.identities.a);
  const reader = await login(fixture.identities.b);
  const outsider = await login(fixture.identities.d);
  const projectId = fixture.projects.a;
  const workshop = `/api/e2/projects/${projectId}`;
  const workflow = `/api/e3/projects/${projectId}`;

  async function success(method: string, url: string, status: number, body?: unknown) {
    const response = await call(owner, method, url, body);
    expect(response.status).toBe(status);
    return response.json();
  }
  const { conversation } = await success("POST", `${workshop}/conversations`, 201, {
    requestKey: randomUUID(),
    title: "Titre atelier hors sélection",
  });
  const own = `${workshop}/conversations/${conversation.id}`;
  const syntheticSecret = `ghp_${"fauxtemoin".repeat(4)}`;
  const unshared = `Message du même atelier hors sélection ${syntheticSecret}`;
  const outside = "Titre d’un autre atelier privé";
  const selectedText = "Texte choisi 🧪\n";
  const attachmentText = "Pièce choisie é\r\n";
  const { conversation: neighbor } = await success("POST", `${workshop}/conversations`, 201, {
    requestKey: randomUUID(),
    title: outside,
  });
  await success("POST", `${own}/messages`, 201, {
    requestKey: randomUUID(),
    expectedRevision: 1,
    text: unshared,
  });
  const { message } = await success("POST", `${own}/messages`, 201, {
    requestKey: randomUUID(),
    expectedRevision: 2,
    text: selectedText,
  });
  const { attachment } = await success("POST", `${own}/attachments`, 201, {
    name: "octets.txt",
    mediaType: "text/plain",
    base64: Buffer.from(attachmentText).toString("base64"),
  });
  await success("PUT", `${own}/draft`, 200, {
    expectedRevision: 1,
    objective: "Objectif approuvé",
    result: "Résultat approuvé",
    criteria: ["Préserve le texte"],
    impacts: "",
  });
  const current = await success("GET", own, 200);
  const catalog = await success("GET", `${workshop}/sources`, 200);
  const source = catalog.sources.find((item: { status: string }) => item.status === "active");
  expect(source).toBeDefined();
  const excerpt = { sourceId: source.sourceId, version: source.version, start: 0, end: 3 };
  const excerptText = Array.from(source.text as string)
    .slice(0, 3)
    .join("");
  const { preview: share } = await success("POST", `${own}/previews/share`, 201, {
    expectedRevision: current.conversation.revision,
    draftRevision: current.draft.revision,
    includeTitle: false,
    messageIds: [message.id],
    attachmentIds: [attachment.id],
    excerpts: [excerpt],
  });
  await success("POST", `${own}/previews/${share.id}/confirm`, 200, { sha256: share.sha256 });
  const { preview } = await success("POST", `${workflow}/submission-previews`, 201, {
    requestKey: randomUUID(),
    source: {
      kind: "workshop",
      conversationId: conversation.id,
      previewId: share.id,
      sha256: share.sha256,
    },
  });
  await success("POST", `${workflow}/submission-previews/${preview.id}/confirm`, 200, {
    sha256: preview.sha256,
  });
  const { request } = await success("POST", `${workflow}/requests`, 201, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });

  const target = `${workflow}/requests/${request.id}/export`;
  const selection = { expectedRevision: 1 };
  const expectedPayload = {
    title: null,
    objective: "Objectif approuvé",
    result: "Résultat approuvé",
    criteria: ["Préserve le texte"],
    impacts: "",
    messages: [{ role: "user", text: selectedText, sha256: hash(selectedText) }],
    sources: [{ ...excerpt, title: source.title, text: excerptText, sha256: hash(excerptText) }],
    attachments: [
      {
        name: "octets.txt",
        mediaType: "text/plain",
        byteLength: Buffer.byteLength(attachmentText),
        text: attachmentText,
        sha256: hash(attachmentText),
      },
    ],
  };
  const payloadJson = canonicalJson(expectedPayload);
  const manifest = {
    format: "e3-shared-export-v1",
    projectId,
    requestId: request.id,
    revision: 1,
    byteLength: Buffer.byteLength(payloadJson),
    sha256: hash(payloadJson),
  };
  const expected = canonicalJson({
    manifest,
    manifestSha256: hash(canonicalJson(manifest)),
    payload: expectedPayload,
  });
  const namesBefore = readdirSync(path.join(context.artifactRoot, "blobs")).sort();

  for (const cookie of [owner, reader]) {
    const response = await call(cookie, "POST", target, selection);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe(
      `attachment; filename="crewmunk-${request.id}-r1.json"`,
    );
    expect(await response.text()).toBe(expected);
  }
  expect(readdirSync(path.join(context.artifactRoot, "blobs")).sort()).toEqual(namesBefore);
  for (const witness of [
    unshared,
    outside,
    syntheticSecret,
    conversation.id,
    neighbor.id,
    message.id,
    attachment.id,
  ]) {
    expect(expected.includes(witness)).toBe(false);
  }

  async function refused(response: Response, status: number, code: string) {
    expect(response.status).toBe(status);
    expect(response.headers.get("content-disposition")).toBeNull();
    const body = await response.json();
    expect(body.error.code).toBe(code);
    expect(body.payload).toBeUndefined();
  }
  await refused(await call(outsider, "POST", target, selection), 404, "NOT_FOUND");
  await refused(
    await call(outsider, "POST", target.replace(projectId, fixture.projects.b), selection),
    404,
    "NOT_FOUND",
  );
  await refused(
    await call(owner, "POST", target.replace(request.id, neighbor.id), selection),
    404,
    "NOT_FOUND",
  );
  await refused(
    await fetch(origin + target, {
      method: "POST",
      headers: { cookie: reader, "content-type": "application/json" },
      body: JSON.stringify(selection),
    }),
    403,
    "ORIGIN_NOT_ALLOWED",
  );

  const changed = await success("PUT", `${workflow}/requests/${request.id}/revision`, 200, {
    requestKey: randomUUID(),
    expectedVersion: request.version,
    title: "Titre E3 hors paquet partagé",
    objective: `Objectif E3 hors paquet partagé ${syntheticSecret}`,
    result: "Résultat E3 hors paquet partagé",
    criteria: ["Critère E3 hors paquet partagé"],
    impacts: "",
  });
  expect(changed.request.revision).toBe(2);
  const selectionTwo = { expectedRevision: 2 };
  await refused(await call(reader, "POST", target, selection), 409, "REVISION_CONFLICT");

  const {
    rows: [file],
  } = await pool.query(
    "SELECT file_id FROM workflow_request_revisions WHERE request_id=$1 AND revision=2",
    [request.id],
  );
  const snapshotPath = path.join(context.artifactRoot, "blobs", file.file_id);
  const original = readFileSync(snapshotPath);
  const corrupted = Buffer.from(original);
  expect(original.length).toBeGreaterThan(0);
  corrupted[0] = (corrupted[0] ?? 0) ^ 1;
  writeFileSync(snapshotPath, corrupted);
  try {
    await refused(await call(reader, "POST", target, selectionTwo), 409, "CONTENT_UNAVAILABLE");
  } finally {
    writeFileSync(snapshotPath, original);
  }
  const currentExport = await call(reader, "POST", target, selectionTwo);
  expect(currentExport.status).toBe(200);
  const secondManifest = { ...manifest, revision: 2 };
  expect(await currentExport.text()).toBe(
    canonicalJson({
      manifest: secondManifest,
      manifestSha256: hash(canonicalJson(secondManifest)),
      payload: expectedPayload,
    }),
  );

  const blocker = await pool.connect();
  let pending: Promise<Response> | undefined;
  try {
    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM projects WHERE id=$1 FOR UPDATE", [projectId]);
    pending = call(reader, "POST", target, selectionTwo);
    await expect
      .poll(
        async () =>
          (
            await pool.query(
              `SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
         AND wait_event_type='Lock' AND query='SELECT id FROM projects WHERE id=$1 FOR UPDATE'`,
            )
          ).rowCount,
        { timeout: 2500 },
      )
      .toBe(1);
    const removed = await blocker.query(
      "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability='project.read'",
      [projectId, fixture.identities.b.id],
    );
    expect(removed.rowCount).toBe(1);
    await blocker.query("COMMIT");
    await refused(await pending, 404, "NOT_FOUND");
  } finally {
    await blocker.query("ROLLBACK").finally(() => blocker.release());
    await pending?.catch(() => {});
    await pool.query(
      "INSERT INTO project_capabilities VALUES($1,$2,'project.read') ON CONFLICT DO NOTHING",
      [projectId, fixture.identities.b.id],
    );
  }

  await success("DELETE", `${own}/attachments/${attachment.id}`, 200);
  await refused(await call(owner, "POST", target, selectionTwo), 409, "CONTENT_UNAVAILABLE");
  await refused(await call(reader, "POST", target, selectionTwo), 409, "CONTENT_UNAVAILABLE");
  console.info(
    JSON.stringify({ check: "E7-DATA-01", requestId: request.id, revision: 2, status: "PASS" }),
  );
});
it("submission SQL rollback leaves neither request/outbox nor a newly staged private blob", async () => {
  const cookie = await login(fixture.identities.c);
  const p = fixture.projects.a;
  const base = `/api/e3/projects/${p}`;
  const source = {
    kind: "direct",
    title: "Rollback public",
    objective: "Cible de faute SQL",
    result: "Aucun effet",
    criteria: ["Atomique"],
    impacts: "",
    target: { kind: "unqualified" },
  };
  const requestKey = randomUUID();
  const before = readdirSync(path.join(context.artifactRoot, "blobs")).sort();
  await pool.query(
    `CREATE FUNCTION e3_qa_submission_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.request_key='${requestKey}'::uuid THEN RAISE EXCEPTION 'QA controlled fault'; END IF; RETURN NEW; END $$; CREATE TRIGGER e3_qa_submission_fault BEFORE INSERT ON workflow_submission_previews FOR EACH ROW EXECUTE FUNCTION e3_qa_submission_fault()`,
  );
  try {
    const response = await call(cookie, "POST", `${base}/submission-previews`, {
      requestKey,
      source,
    });
    expect(response.status).toBe(500);
    expect(readdirSync(path.join(context.artifactRoot, "blobs")).sort()).toEqual(before);
    expect(
      (
        await pool.query("SELECT 1 FROM workflow_submission_previews WHERE request_key=$1", [
          requestKey,
        ])
      ).rowCount,
    ).toBe(0);
  } finally {
    await pool.query(
      "DROP TRIGGER e3_qa_submission_fault ON workflow_submission_previews; DROP FUNCTION e3_qa_submission_fault()",
    );
  }
});
it("copied snapshot corruption refuses both current and historical reads without leaking its bytes", async () => {
  const cookie = await login(fixture.identities.c);
  const reader = await login(fixture.identities.e);
  const base = `/api/e3/projects/${fixture.projects.a}`;
  const response = await call(cookie, "POST", `${base}/submission-previews`, {
    requestKey: randomUUID(),
    source: {
      kind: "direct",
      title: "Intégrité publique",
      objective: "Intégrité",
      result: "Refus",
      criteria: ["SHA256"],
      impacts: "",
      target: { kind: "unqualified" },
    },
  });
  const { preview } = await response.json();
  await call(cookie, "POST", `${base}/submission-previews/${preview.id}/confirm`, {
    sha256: preview.sha256,
  });
  const sent = await call(cookie, "POST", `${base}/requests`, {
    requestKey: randomUUID(),
    previewId: preview.id,
    sha256: preview.sha256,
  });
  const { request } = await sent.json();
  const row = (
    await pool.query(
      "SELECT file_id FROM workflow_request_revisions WHERE request_id=$1 AND revision=1",
      [request.id],
    )
  ).rows[0];
  writeFileSync(path.join(context.artifactRoot, "blobs", row.file_id), "CORRUPTION PUBLIQUE");
  const historical = await call(reader, "GET", `${base}/requests/${request.id}/revisions/1`);
  expect(historical.status).toBe(409);
  expect(await historical.text()).not.toContain("CORRUPTION PUBLIQUE");
  // The detail is the redacted recovery view: no packet, and none of the corrupted bytes.
  const current = await call(reader, "GET", `${base}/requests/${request.id}`);
  expect(current.status).toBe(200);
  const body = await current.text();
  expect(body).not.toContain("CORRUPTION PUBLIQUE");
  expect(JSON.parse(body).request).toMatchObject({ packetAvailable: false, packet: null });
});
// E10 lot 2: people, rights and helpers to write and accept architecture documents in project a.
// Rights the fixture lacks are added for the test and removed by `cleanup`.
const screens = { "x-crewmunk-project-representation": "3" };
async function referenceKit() {
  const { b, c } = fixture.identities;
  const projectId = fixture.projects.a;
  const people = {
    a: await login(fixture.identities.a),
    d: await login(fixture.identities.d),
    e: await login(fixture.identities.e),
    b: await login(b),
    c: await login(c),
  };
  const e3 = `/api/e3/projects/${projectId}`;
  const references = (project: string) => `/api/e6/projects/${project}/references`;
  async function ok(
    who: keyof typeof people,
    method: string,
    url: string,
    body?: unknown,
    headers: Record<string, string> = screens,
  ) {
    const response = await call(people[who], method, url, body, headers);
    expect(response.status, `${method} ${url}`).toBeLessThan(300);
    return response.json();
  }
  async function search(
    q: string,
    who: keyof typeof people = "e",
    project = projectId,
    headers: Record<string, string> = {},
  ) {
    const response = await call(
      people[who],
      "GET",
      `${references(project)}?q=${encodeURIComponent(q)}`,
      undefined,
      headers,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return E6ReferenceSearchResponseSchema.parse(await response.json()).items;
  }
  async function submit(title: string, channel = "architecture") {
    const { preview } = await ok("a", "POST", `${e3}/submission-previews`, {
      requestKey: randomUUID(),
      source: {
        kind: "direct",
        title,
        objective: "Consigner une décision d’architecture",
        result: "Décision acceptée",
        criteria: ["Décision argumentée"],
        impacts: "",
        target: { kind: "unqualified" },
      },
    });
    await ok("a", "POST", `${e3}/submission-previews/${preview.id}/confirm`, {
      sha256: preview.sha256,
    });
    const { request } = await ok("a", "POST", `${e3}/requests`, {
      requestKey: randomUUID(),
      previewId: preview.id,
      sha256: preview.sha256,
    });
    return (
      await ok("a", "PUT", `${e3}/requests/${request.id}/triage`, {
        requestKey: randomUUID(),
        expectedVersion: request.version,
        channel,
        risk: "low",
        priority: 0,
      })
    ).request;
  }
  const added = (
    await pool.query(
      `INSERT INTO project_capabilities(project_id,user_id,capability)
       VALUES($1,$2,'project.review_document'),($1,$3,'project.accept_document')
       ON CONFLICT DO NOTHING RETURNING user_id,capability`,
      [projectId, b.id, c.id],
    )
  ).rows;
  async function cleanup() {
    for (const row of added)
      await pool.query(
        "DELETE FROM project_capabilities WHERE project_id=$1 AND user_id=$2 AND capability=$3",
        [projectId, row.user_id, row.capability],
      );
  }
  const decision = await submit("Paiements récurrents");
  const { request: planned } = await ok("a", "PUT", `${e3}/requests/${decision.id}/plan`, {
    requestKey: randomUUID(),
    expectedVersion: decision.version,
    plan: {
      format: "e3-plan-v1",
      tasks: [
        {
          key: "schema",
          title: "Présenter le schéma",
          deliverable: "Note d’architecture",
          criteria: ["Décision argumentée"],
          dependencies: [],
        },
      ],
    },
  });
  const architecture = {
    kind: "adr",
    task: { requestId: decision.id, planRevision: planned.plan.revision, taskKey: "schema" },
    code: { commitSha: "b".repeat(40), path: "apps/api/src/workflow/document.ts" },
  };
  // Drafts (and, unless told otherwise, mandates, reviews and accepts) one document version.
  async function document(
    requestId: string,
    text: string,
    {
      accept = true,
      adr = true,
      convention,
    }: { accept?: boolean; adr?: boolean; convention?: { scope: string } } = {},
  ) {
    const url = `/api/e6/projects/${projectId}/requests/${requestId}/document`;
    let current = await ok("a", "GET", url);
    const step = async (who: keyof typeof people, data: object) => {
      current = await ok(who, "POST", url, {
        requestKey: randomUUID(),
        expectedVersion: current.version,
        expectedRequestVersion: current.requestVersion,
        ...data,
      });
    };
    await step("a", {
      kind: "draft",
      text,
      ...(adr && { architecture }),
      ...(convention && { convention }),
    });
    if (!accept) return current;
    await step("a", { kind: "mandate", reviewerId: b.id, acceptorId: c.id });
    const observed = () => ({ sha256: current.draft.sha256, basis: current.basis });
    await step("b", { kind: "review", outcome: "approved", note: "", ...observed() });
    await step("c", { kind: "accept", ...observed() });
    expect(current.status).toBe("accepted");
    return current;
  }
  const version = async (id: string) =>
    (await ok("a", "GET", `${e3}/requests/${id}`)).request.version;
  return {
    people,
    projectId,
    e3,
    references,
    ok,
    search,
    submit,
    cleanup,
    decision,
    architecture,
    document,
    version,
  };
}
it("E10-REF-01 finds accepted architecture references in French with their status, never withdrawn or unaccepted text", async () => {
  const kit = await referenceKit();
  const { people, projectId, e3, references, ok, search, submit, decision, architecture } = kit;
  const { document, version } = kit;
  const { c } = fixture.identities;
  try {
    const paid = await document(
      decision.id,
      "Les paiements récurrents passent par une file idempotente, distincte de l’archivage.",
    );

    const invoicing = await submit("Facturation mensuelle");
    await document(invoicing.id, "La facturation mensuelle arrondit chaque ligne au centime.");
    await ok("a", "PUT", `${e3}/requests/${invoicing.id}/revision`, {
      requestKey: randomUUID(),
      expectedVersion: await version(invoicing.id),
      title: "Facturation révisée",
      objective: "Revoir l’arrondi",
      result: "Décision acceptée",
      criteria: ["Décision argumentée"],
      impacts: "",
    });

    // The accepted text holds a 1,500-letter word: the excerpt is cut within its bound.
    const archive = await submit("Archivage des journaux");
    const archived = await document(
      archive.id,
      `Les journaux restent trois ans, ${"x".repeat(1500)}, puis l’archivage les efface.`,
    );
    const newer = "L’archivage des journaux passe à cinq ans, mot témoin zorglubien.";
    await document(archive.id, newer, { accept: false });

    const unaccepted = await submit("Chiffrement des pièces jointes");
    await document(unaccepted.id, "Le chiffrement zorglubien protège les pièces jointes.", {
      accept: false,
    });
    const withdrawn = await submit("Sauvegarde nocturne");
    await document(withdrawn.id, "La sauvegarde nocturne zorglubienne copie la base.");
    await ok("a", "POST", `${e3}/requests/${withdrawn.id}/cancel`, {
      requestKey: randomUUID(),
      expectedVersion: await version(withdrawn.id),
    });

    // French stemming: the singular finds the plural.
    const [found, ...others] = await search("paiement");
    expect(others).toEqual([]);
    expect(found).toMatchObject({
      requestId: decision.id,
      title: "Paiements récurrents",
      status: "accepted",
      draftVersion: paid.draft.version,
      requestRevision: paid.draft.requestRevision,
      sha256: paid.draft.sha256,
      architecture,
      acceptedBy: c.id,
    });
    expect(found?.excerpt).toContain(
      `${E6ReferenceHighlight.start}paiements${E6ReferenceHighlight.end}`,
    );
    // Accepted, then the request was revised: still found under its accepted title, invalidated.
    expect(await search("facturation")).toMatchObject([
      { requestId: invoicing.id, title: "Facturation mensuelle", status: "invalidated" },
    ]);
    expect(await search("révisée")).toEqual([]);
    // Accepted, then redrafted: the accepted text is found, the newer draft is not searched. A
    // match in the title ranks before a match in the text alone.
    const archiveHits = await search("archivage");
    expect(archiveHits).toMatchObject([
      { requestId: archive.id, status: "revision_pending", sha256: archived.draft.sha256 },
      { requestId: decision.id, status: "accepted" },
    ]);
    const excerpt = archiveHits[0]?.excerpt ?? "";
    expect(excerpt).not.toContain("cinq");
    expect(excerpt.length).toBeLessThanOrEqual(E6ReferenceExcerptLength);
    expect(excerpt.endsWith("…")).toBe(true);
    // French elision: "l’archivage" is indexed and highlighted as "archivage", whatever LC_CTYPE.
    expect(archiveHits[1]?.excerpt).toContain(
      `l'${E6ReferenceHighlight.start}archivage${E6ReferenceHighlight.end}`,
    );
    expect(await search("l‘archivage")).toMatchObject([
      { requestId: archive.id },
      { requestId: decision.id },
    ]);
    expect(await search("l’archivage")).toMatchObject([
      { requestId: archive.id },
      { requestId: decision.id },
    ]);
    // A draft never accepted and a withdrawn request reveal neither title nor text.
    expect(await search("zorglubien")).toEqual([]);
    expect(await search("chiffrement OR sauvegarde")).toEqual([]);
    // The newer draft accepted in turn replaces the older one in the search.
    const latest = await document(archive.id, newer, { accept: true });
    expect(await search("trois")).toEqual([]);
    expect(await search("cinq")).toMatchObject([
      { requestId: archive.id, status: "accepted", draftVersion: latest.draft.version },
    ]);
    // Moved out of the architecture channel and accepted there as a plain document: the ADR
    // accepted before stays found, archived as in the register; the plain text is not searched.
    await ok("a", "PUT", `${e3}/requests/${invoicing.id}/triage`, {
      requestKey: randomUUID(),
      expectedVersion: await version(invoicing.id),
      channel: "documentation",
      risk: "low",
      priority: 0,
    });
    await document(invoicing.id, "Note de facturation sans référence d’architecture.", {
      adr: false,
    });
    expect(await search("facturation")).toMatchObject([
      { requestId: invoicing.id, title: "Facturation mensuelle", status: "archived" },
    ]);
    expect(await search("référence")).toEqual([]);
    // Another project and an outsider see nothing; the query is bounded plain text.
    expect(await search("paiement", "d", fixture.projects.b)).toEqual([]);
    const outsider = await call(people.d, "GET", `${references(projectId)}?q=paiement`);
    expect(outsider.status).toBe(404);
    expect(await outsider.text()).not.toContain("Paiements");
    for (const q of ["", "   ", "x".repeat(201)])
      expect(
        (await call(people.e, "GET", `${references(projectId)}?q=${encodeURIComponent(q)}`)).status,
      ).toBe(400);
  } finally {
    await kit.cleanup();
  }
});
it("E10-REF-03 lists conventions in force with their same-scope conflicts, for representation 3 only", async () => {
  const kit = await referenceKit();
  const { people, projectId, e3, ok, search, submit, document, version } = kit;
  const { c } = fixture.identities;
  const conventions = `/api/e6/projects/${projectId}/conventions`;
  const register = async (who: keyof typeof people = "e") =>
    E6ConventionRegisterResponseSchema.parse(await ok(who, "GET", conventions)).items;
  try {
    const toolbar = await submit("Barres d’outils au clavier");
    await document(toolbar.id, "Une barre d’outils réinitialise sa sélection avec Échap.", {
      convention: { scope: "Barres d’outils" },
    });
    // The same scope up to case, accents and spacing: the two conventions conflict.
    const rival = await submit("Barres d’outils à la souris");
    await document(rival.id, "Une barre d’outils garde sa sélection jusqu’au clic suivant.", {
      convention: { scope: "  BARRES  D’OUTILS " },
    });
    const mobile = await submit("Écrans mobiles");
    await document(mobile.id, "Un écran mobile place ses actions en bas.", {
      convention: { scope: "Écrans mobiles" },
    });
    // Never accepted: not a convention yet.
    const pending = await submit("Formulaires");
    await document(pending.id, "Un formulaire valide à la sortie du champ.", {
      accept: false,
      convention: { scope: "Formulaires" },
    });
    const listed = await register();
    const mine = listed.filter((item) =>
      [toolbar.id, rival.id, mobile.id, pending.id].includes(item.requestId),
    );
    expect(mine.map((item) => item.requestId).sort()).toEqual(
      [toolbar.id, rival.id, mobile.id].sort(),
    );
    expect(mine.find((item) => item.requestId === toolbar.id)).toMatchObject({
      status: "accepted",
      convention: { scope: "Barres d’outils" },
      acceptedBy: c.id,
      conflictsWith: [rival.id],
    });
    expect(mine.find((item) => item.requestId === rival.id)?.conflictsWith).toEqual([toolbar.id]);
    expect(mine.find((item) => item.requestId === mobile.id)?.conflictsWith).toEqual([]);
    // Representation 3 sees the scope in the search; an older client sees the ADR alone.
    expect(await search("sélection", "e", projectId, screens)).toMatchObject([
      { convention: { scope: expect.any(String) } },
      { convention: { scope: expect.any(String) } },
    ]);
    for (const item of await search("sélection")) expect(item.convention).toBeUndefined();
    const url = `/api/e6/projects/${projectId}/requests/${toolbar.id}/document`;
    expect((await ok("e", "GET", url)).draft.convention).toEqual({ scope: "Barres d’outils" });
    const legacy = await ok("e", "GET", url, undefined, {});
    expect(legacy.draft.convention).toBeUndefined();
    expect(JSON.stringify(legacy.history)).not.toContain("convention");
    const draftVersion = mine.find((item) => item.requestId === toolbar.id)?.draftVersion;
    const revision = `${url}/revisions/${draftVersion}`;
    expect((await ok("e", "GET", revision)).draft.convention).toEqual({ scope: "Barres d’outils" });
    expect((await ok("e", "GET", revision, undefined, {})).draft.convention).toBeUndefined();
    // The rival's request is revised: no longer in force, the conflict is gone.
    await ok("a", "PUT", `${e3}/requests/${rival.id}/revision`, {
      requestKey: randomUUID(),
      expectedVersion: await version(rival.id),
      title: "Barres d’outils à la souris",
      objective: "Revoir la sélection",
      result: "Décision acceptée",
      criteria: ["Décision argumentée"],
      impacts: "",
    });
    const settled = await register();
    expect(settled.find((item) => item.requestId === rival.id)).toMatchObject({
      status: "invalidated",
      conflictsWith: [],
    });
    expect(settled.find((item) => item.requestId === toolbar.id)?.conflictsWith).toEqual([]);
    // Only an architecture draft is adopted as a convention; an outsider reads nothing.
    const note = await submit("Note de service", "documentation");
    const noteUrl = `/api/e6/projects/${projectId}/requests/${note.id}/document`;
    const current = await ok("a", "GET", noteUrl);
    const refused = await call(
      people.a,
      "POST",
      noteUrl,
      {
        requestKey: randomUUID(),
        expectedVersion: current.version,
        expectedRequestVersion: current.requestVersion,
        kind: "draft",
        text: "Une note.",
        convention: { scope: "Notes" },
      },
      screens,
    );
    expect(refused.status).toBe(400);
    // An older client cannot show a convention, so it cannot write one either.
    const adr = await ok("a", "GET", url);
    const legacyWrite = await call(
      people.a,
      "POST",
      url,
      {
        requestKey: randomUUID(),
        expectedVersion: adr.version,
        expectedRequestVersion: adr.requestVersion,
        kind: "draft",
        text: "Les barres d’outils restent en haut.",
        architecture: adr.draft.architecture,
        convention: { scope: "Barres d’outils" },
      },
      { "x-crewmunk-project-representation": "2" },
    );
    expect(legacyWrite.status).toBe(400);
    expect((await ok("a", "GET", url)).version).toBe(adr.version);
    expect((await call(people.d, "GET", conventions)).status).toBe(404);
  } finally {
    await kit.cleanup();
  }
});
it("E10-H2-07 a project's index choice: on by default, switched off by whoever manages the workflow, read by its members only", async () => {
  // No reference kit: it would add a request to project a, whose request limit later suites need.
  const projectId = fixture.projects.a;
  const people = {
    a: await login(fixture.identities.a),
    d: await login(fixture.identities.d),
    e: await login(fixture.identities.e),
  };
  const ok = async (who: keyof typeof people, method: string, url: string, body?: unknown) => {
    const response = await call(people[who], method, url, body, screens);
    expect(response.status, `${method} ${url}`).toBeLessThan(300);
    return response.json();
  };
  const url = `/api/e6/projects/${projectId}/memory-index`;
  try {
    // This API runs no index: the choice is still shown and kept, and searching is PostgreSQL's.
    expect(E6MemoryIndexResponseSchema.parse(await ok("e", "GET", url))).toEqual({
      available: false,
      enabled: true,
      canManage: false,
      provider: null,
    });
    expect(E6MemoryIndexResponseSchema.parse(await ok("a", "GET", url)).canManage).toBe(true);
    const body = { enabled: false };
    expect((await call(people.e, "PUT", url, body, screens)).status).toBe(403);
    expect((await call(people.d, "GET", url, undefined, screens)).status).toBe(404);
    expect((await call(people.d, "PUT", url, body, screens)).status).toBe(404);
    expect((await call(people.a, "PUT", url, { enabled: "no" }, screens)).status).toBe(400);
    expect(E6MemoryIndexResponseSchema.parse(await ok("a", "PUT", url, body))).toEqual({
      available: false,
      enabled: false,
      canManage: true,
      provider: null,
    });
    expect(E6MemoryIndexResponseSchema.parse(await ok("e", "GET", url)).enabled).toBe(false);
    const { rows } = await pool.query(
      "SELECT enabled,changed_by FROM project_memory_index WHERE project_id=$1",
      [projectId],
    );
    expect(rows).toEqual([{ enabled: false, changed_by: fixture.identities.a.id }]);
    const searched = await call(
      people.e,
      "GET",
      `/api/e6/projects/${projectId}/references?q=barre`,
    );
    expect(searched.status).toBe(200);
  } finally {
    await pool.query("DELETE FROM project_memory_index WHERE project_id=$1", [projectId]);
  }
});
// One test for the search and the indexer: each reference kit and each request counts against
// project a's request limit, which the worker suite after this one still needs.
it("E10-H2-08 with an index, the indexer brings the bank to the register and a search shows its hits first, each read again; a failing index leaves PostgreSQL, an opted-out project is emptied and sends nothing", async () => {
  const kit = await referenceKit();
  const { people, projectId, document, submit, e3, ok, version } = kit;
  // Hindsight stand-ins. The first answers recall with the ids it is given, or fails; the second
  // keeps documents per bank.
  const hits: string[] = [];
  const seen: string[] = [];
  let failing = false;
  const recall = createServer(async (req, res) => {
    for await (const _ of req);
    seen.push(`${req.method} ${req.url}`);
    if (failing) return res.writeHead(500).end();
    if (req.method === "POST" && req.url?.endsWith("/memories/recall"))
      return res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          results: hits.map((id, n) => ({ id: String(n), text: "fait", document_id: id })),
        }),
      );
    res.writeHead(404).end();
  });
  const banks = new Map<string, Set<string>>();
  const store = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const url = new URL(req.url ?? "/", "http://x");
    const [, bank = "", rest = ""] = /^\/v1\/default\/banks\/([^/]+)(.*)$/.exec(url.pathname) ?? [];
    const json = (value: unknown) =>
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (req.method === "PUT" && rest === "") {
      banks.set(bank, banks.get(bank) ?? new Set());
      return json({});
    }
    const held = banks.get(bank);
    if (!held) return res.writeHead(404).end();
    if (req.method === "DELETE" && rest === "") {
      banks.delete(bank);
      return json({ success: true });
    }
    if (req.method === "GET" && rest === "/documents") {
      const offset = Number(url.searchParams.get("offset"));
      return json({ items: [...held].slice(offset, offset + 100).map((id) => ({ id })) });
    }
    if (req.method === "POST" && rest === "/memories") {
      for (const item of JSON.parse(text).items) held.add(item.document_id);
      return json({ success: true });
    }
    if (req.method === "DELETE" && rest.startsWith("/documents/"))
      return held.delete(decodeURIComponent(rest.slice(11)))
        ? json({ success: true })
        : res.writeHead(404).end();
    res.writeHead(404).end();
  });
  for (const server of [recall, store]) {
    server.listen(0, "127.0.0.1");
    await new Promise((resolve) => server.once("listening", resolve));
  }
  const origin = (server: typeof recall) =>
    `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  // A second API on the same database serving the register with that index: sign-in and the
  // register's routes only, as the full API registers them. Fastify as the API resolves it (the
  // quality workspace does not depend on it).
  const { default: Fastify } = (await import(
    createRequire(new URL("../../apps/api/package.json", import.meta.url)).resolve("fastify")
  )) as { default: (options: object) => ReturnType<typeof buildApp> };
  const indexed = Fastify({ logger: false });
  const services = createApplicationServices(context);
  indexed.addHook("onClose", () => services.pool.end());
  registerE1(indexed, services, context);
  registerWorkflowDocument(
    indexed,
    services,
    hindsightIndex({ origin: origin(recall), provider: "opencode-go" }),
  );
  const sweep = startMemoryIndexer(
    indexed,
    services,
    hindsightIndex({ origin: origin(store) }),
    3_600_000,
  );
  const indexedOrigin = await indexed.listen({ host: "127.0.0.1", port: 0 });
  const bank = () => [...(banks.get(`crewmunk-${projectId}`) ?? [])].sort();
  const searchVia = async (q: string) => {
    const response = await fetch(
      `${indexedOrigin}/api/e6/projects/${projectId}/references?q=${encodeURIComponent(q)}`,
      {
        headers: {
          cookie: people.e,
          origin: context.webOrigin,
          "x-crewmunk-csrf": "1",
          ...screens,
        },
      },
    );
    expect(response.status).toBe(200);
    return E6ReferenceSearchResponseSchema.parse(await response.json()).items;
  };
  const documentId = (requestId: string, current: { draft: { version: number; sha256: string } }) =>
    `${requestId}:${current.draft.version}:${current.draft.sha256}`;
  try {
    // Where an index runs, people see it, and the provider the deployment named at install.
    const answer = await fetch(`${indexedOrigin}/api/e6/projects/${projectId}/memory-index`, {
      headers: { cookie: people.e, origin: context.webOrigin, "x-crewmunk-csrf": "1", ...screens },
    });
    expect(E6MemoryIndexResponseSchema.parse(await answer.json())).toEqual({
      available: true,
      enabled: true,
      canManage: false,
      provider: "opencode-go",
    });
    const kept = await submit("Journal des accès");
    const first = await document(kept.id, "Chaque accès est consigné avec son auteur.");
    const later = await document(kept.id, "Chaque accès est consigné avec son auteur et sa date.");
    const gone = await submit("Purge mensuelle");
    const purged = await document(gone.id, "La purge efface les brouillons du mois.");
    // The indexer retains the latest accepted draft of each reference, never a superseded one.
    await sweep();
    expect(bank()).toEqual(
      expect.arrayContaining([documentId(kept.id, later), documentId(gone.id, purged)]),
    );
    expect(bank()).not.toContain(documentId(kept.id, first));
    // Withdrawn: it leaves at the next sweep; a second sweep with nothing new changes nothing.
    await ok("a", "POST", `${e3}/requests/${gone.id}/cancel`, {
      requestKey: randomUUID(),
      expectedVersion: await version(gone.id),
    });
    await sweep();
    expect(bank()).toContain(documentId(kept.id, later));
    expect(bank()).not.toContain(documentId(gone.id, purged));
    const before = bank();
    await sweep();
    expect(bank()).toEqual(before);
    // The index may lag: a withdrawn request, a superseded draft, another project's id, junk.
    hits.push(
      documentId(gone.id, purged),
      documentId(kept.id, first),
      documentId(kept.id, later),
      `${randomUUID()}:1:${"a".repeat(64)}`,
      "étranger",
    );
    // PostgreSQL finds nothing for this word: the one current hit is shown, from the register.
    const found = await searchVia("traçabilité");
    expect(found.map((item) => [item.requestId, item.draftVersion, item.status])).toEqual([
      [kept.id, later.draft.version, "accepted"],
    ]);
    expect(found[0]?.excerpt).toContain("sa date");
    expect(seen).toContain(`POST /v1/default/banks/crewmunk-${projectId}/memories/recall`);
    // The index fails: the search is PostgreSQL's, as without one.
    failing = true;
    expect((await searchVia("accès")).map((item) => item.requestId)).toEqual([kept.id]);
    expect(await searchVia("traçabilité")).toEqual([]);
    // Opted out: nothing is sent to the index, and the next sweep empties the project's bank.
    failing = false;
    await ok("a", "PUT", `/api/e6/projects/${projectId}/memory-index`, { enabled: false });
    seen.length = 0;
    expect(await searchVia("traçabilité")).toEqual([]);
    expect(seen.filter((line) => line.includes("/recall"))).toEqual([]);
    await sweep();
    expect(bank()).toEqual([]);
    expect(banks.has(`crewmunk-${projectId}`), "the bank is deleted, not only emptied").toBe(false);
  } finally {
    await pool.query("DELETE FROM project_memory_index WHERE project_id=$1", [projectId]);
    await indexed.close();
    for (const server of [recall, store]) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await kit.cleanup();
  }
});
it("E10-PLAN-01 a plan task retains a check from the latest accepted decision, for representation 3 only", async () => {
  const kit = await referenceKit();
  const { people, e3, ok, submit, decision, document } = kit;
  const legacy = { "x-crewmunk-project-representation": "2" };
  try {
    const accepted = await document(
      decision.id,
      "La sélection de la galerie se réinitialise au clavier avec la touche Échap.",
    );
    const gallery = await submit("Refaire la barre d’outils de la galerie", "application");
    const reference = {
      requestId: decision.id,
      draftVersion: accepted.draft.version,
      sha256: accepted.draft.sha256,
      check: "Vérifier que la touche Échap réinitialise la sélection au clavier.",
    };
    const task = {
      key: "toolbar",
      title: "Refaire la barre d’outils",
      deliverable: "Barre d’outils",
      criteria: ["La barre d’outils s’utilise au clavier"],
      dependencies: [],
    };
    const plan = (references?: object[], current = gallery) => ({
      requestKey: randomUUID(),
      expectedVersion: current.version,
      plan: { format: "e3-plan-v1", tasks: [{ ...task, ...(references && { references }) }] },
    });
    const planUrl = `${e3}/requests/${gallery.id}/plan`;
    const put = (body: object, headers: Record<string, string> = screens) =>
      call(people.a, "PUT", planUrl, body, headers);
    const code = async (response: Response) => (await response.json()).error?.code;
    // Only the request's latest accepted draft, of this project, never the request itself.
    for (const wrong of [
      { ...reference, sha256: "f".repeat(64) },
      { ...reference, draftVersion: reference.draftVersion + 1 },
      { ...reference, requestId: gallery.id },
    ]) {
      const refused = await put(plan([wrong]));
      expect(refused.status).toBe(422);
      expect(await code(refused)).toBe("PLAN_INVALID");
    }
    // An older client cannot show a retained check, so it cannot write one.
    expect((await put(plan([reference]), legacy)).status).toBe(400);
    const { request: saved } = await ok("a", "PUT", planUrl, plan([reference]));
    expect(saved.plan.payload.tasks[0].references).toEqual([reference]);
    // Retaining starts nothing: no run exists for the request.
    const runs = await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [gallery.id]);
    expect(runs.rowCount).toBe(0);
    // An older client reads the plan without it, and cannot save over it.
    const read = await ok("a", "GET", `${e3}/requests/${gallery.id}`, undefined, legacy);
    expect(read.request.plan.payload.tasks[0].references).toBeUndefined();
    const over = await put(plan(undefined, saved), legacy);
    expect(over.status).toBe(409);
    expect(await code(over)).toBe("REVISION_CONFLICT");
    // A newer draft of the decision is not accepted yet: the accepted one stays retainable.
    await document(decision.id, "La sélection se réinitialise aussi au toucher.", {
      accept: false,
    });
    const reworded = { ...reference, check: "Vérifier Échap au clavier sur la nouvelle barre." };
    const { request: kept } = await ok("a", "PUT", planUrl, plan([reworded], saved));
    expect(kept.plan.revision).toBe(saved.plan.revision + 1);
    // One check covers the whole plan: two tasks may retain the same decision, and one wrong
    // reference refuses the plan whatever the others hold.
    const twoTasks = (second: object, current: { version: number }) => ({
      requestKey: randomUUID(),
      expectedVersion: current.version,
      plan: {
        format: "e3-plan-v1",
        tasks: [
          { ...task, references: [reworded] },
          { ...task, key: "keyboard", title: "Tester au clavier", references: [second] },
        ],
      },
    });
    const { request: both } = await ok("a", "PUT", planUrl, twoTasks(reference, kept));
    expect(both.plan.payload.tasks.map((t: { references: object[] }) => t.references)).toEqual([
      [reworded],
      [reference],
    ]);
    const mixed = await put(
      twoTasks({ ...reference, draftVersion: reference.draftVersion + 1 }, both),
    );
    expect(mixed.status).toBe(422);
    expect(await code(mixed)).toBe("PLAN_INVALID");
    // A cancelled decision is no longer retainable, even at its accepted draft.
    await ok("a", "POST", `${e3}/requests/${decision.id}/cancel`, {
      requestKey: randomUUID(),
      expectedVersion: (await ok("a", "GET", `${e3}/requests/${decision.id}`)).request.version,
    });
    const cancelled = await put(plan([reworded], both));
    expect(cancelled.status).toBe(422);
    expect(await code(cancelled)).toBe("PLAN_INVALID");
  } finally {
    await kit.cleanup();
  }
});
it("E10-PLAN-02 an approved plan may authorize extra checks, under the project's current test setting", async () => {
  const kit = await referenceKit();
  const { people, projectId, e3, ok, submit } = kit;
  const legacy = { "x-crewmunk-project-representation": "2" };
  try {
    // Read, never changed here: other suites own the setting's revisions.
    const settings = await ok("a", "GET", `/api/e1/projects/${projectId}/test-settings`);
    const recorded = { mode: settings.mode, revision: settings.revision };
    const gallery = await submit("Vérifier la galerie au clavier", "application");
    const extraChecks = {
      families: ["unit", "browser"],
      maxChecks: 3,
      maxMinutes: 15,
      maxCostEur: null,
    };
    const task = {
      key: "keyboard",
      title: "Vérifier la galerie au clavier",
      deliverable: "Galerie utilisable au clavier",
      criteria: ["Échap réinitialise la sélection"],
      dependencies: [],
    };
    const body = (
      plan: { tasks?: object[]; testSettings?: object; budgetEur?: number },
      current: { version: number } = gallery,
    ) => ({
      requestKey: randomUUID(),
      expectedVersion: current.version,
      plan: { format: "e3-plan-v1", tasks: [{ ...task, extraChecks }], ...plan },
    });
    const planUrl = `${e3}/requests/${gallery.id}/plan`;
    const put = (b: object, headers: Record<string, string> = screens) =>
      call(people.a, "PUT", planUrl, b, headers);
    const code = async (response: Response) => (await response.json()).error?.code;
    // The setting is recorded exactly when a task authorizes extra checks.
    expect((await put(body({}))).status).toBe(400);
    expect((await put(body({ tasks: [task], testSettings: recorded }))).status).toBe(400);
    // The extra checks stay within the plan's cap.
    const capped = body({
      testSettings: recorded,
      budgetEur: 1,
      tasks: [{ ...task, maxCostEur: 1, extraChecks: { ...extraChecks, maxCostEur: 2 } }],
    });
    expect((await put(capped)).status).toBe(400);
    // Written under a setting that is not the project's current one: the plan is stale.
    for (const stale of [
      { ...recorded, revision: recorded.revision + 1 },
      { ...recorded, mode: recorded.mode === "propose" ? "auto_within_budget" : "propose" },
    ]) {
      const refused = await put(body({ testSettings: stale }));
      expect(refused.status).toBe(409);
      expect(await code(refused)).toBe("REVISION_CONFLICT");
    }
    // An older client cannot show the authorization, so it cannot write one.
    expect((await put(body({ testSettings: recorded }), legacy)).status).toBe(400);
    const { request: saved } = await ok("a", "PUT", planUrl, body({ testSettings: recorded }));
    expect(saved.plan.payload.testSettings).toEqual(recorded);
    expect(saved.plan.payload.tasks[0].extraChecks).toEqual(extraChecks);
    // Authorizing starts nothing.
    const runs = await pool.query("SELECT 1 FROM workflow_runs WHERE request_id=$1", [gallery.id]);
    expect(runs.rowCount).toBe(0);
    // An older client reads the plan without it, also at its revision, and cannot save over it.
    const read = await ok("a", "GET", `${e3}/requests/${gallery.id}`, undefined, legacy);
    expect(read.request.plan.payload.testSettings).toBeUndefined();
    expect(read.request.plan.payload.tasks[0].extraChecks).toBeUndefined();
    const revision = await ok(
      "a",
      "GET",
      `${e3}/requests/${gallery.id}/plans/${saved.plan.revision}`,
      undefined,
      legacy,
    );
    expect(revision.plan.payload.testSettings).toBeUndefined();
    expect(revision.plan.payload.tasks[0].extraChecks).toBeUndefined();
    const over = await put(body({ tasks: [task] }, saved), legacy);
    expect(over.status).toBe(409);
    expect(await code(over)).toBe("REVISION_CONFLICT");
    // A cost in cents binds as cents (canonical JSON takes integers only).
    const centsBody = body({
      testSettings: recorded,
      tasks: [{ ...task, extraChecks: { ...extraChecks, maxCostEur: 12.34 } }],
    });
    const { request: cents } = await ok("a", "PUT", planUrl, body(centsBody.plan, saved));
    expect(cents.plan.payload.tasks[0].extraChecks.maxCostEur).toBe(12.34);
    // Dropping the authorization drops the recorded setting with it.
    const { request: plain } = await ok("a", "PUT", planUrl, body({ tasks: [task] }, cents));
    expect(plain.plan.payload.testSettings).toBeUndefined();
    expect(plain.plan.revision).toBe(saved.plan.revision + 2);
  } finally {
    await kit.cleanup();
  }
});
it("transmitted submission previews no longer consume the active precommit allowance", async () => {
  const rows = await pool.query(
    "SELECT p.invalidated_at IS NOT NULL retired FROM workflow_submission_previews p JOIN workflow_requests r ON r.source_preview_id=p.id WHERE p.owner_id=$1",
    [fixture.identities.a.id],
  );
  expect((rows.rowCount ?? 0) > 0).toBe(true);
  expect(rows.rows.every((x) => x.retired)).toBe(true);
});
